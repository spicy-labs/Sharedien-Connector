import { Connector, Media } from "@chili-publish/studio-connectors";

/*
 * GraFx Studio Media Connector for Sharedien (Public API v15).
 *
 * Authentication has two modes:
 *
 * 1. GraFx-managed (deployed connectors). The connector's auth is configured
 *    with `connector-cli set-auth` as oAuth2ResourceOwnerPassword (Sharedien
 *    password grant). The GraFx proxy fetches the token and adds the
 *    Authorization header to every proxied request itself; any Authorization
 *    header the connector sets is NOT passed through by the proxy.
 *
 * 2. Self-managed (local `connector-cli debug` only). When the runtime options
 *    TOKEN_URL, USERNAME and PASSWORD are all set, the connector requests its
 *    own token and sets the Authorization header on Sharedien API calls.
 *
 * Signed storage URLs (derivation "uri") carry their own SAS signature and are
 * always fetched WITHOUT an Authorization header: the connector never sets one
 * on them, and `X-GraFx-Proxy-Exclude-Headers: Authorization` tells the GraFx
 * proxy to strip the one it would otherwise add.
 */

// ---------------------------------------------------------------------------
// Sharedien DTOs (subset of the v15 OpenAPI schema)
// ---------------------------------------------------------------------------

type TranslatedValue = { dataLanguageIdentifier?: string | null; value?: string | null };

type PropertyValue = {
  identifier?: string | null;
  propertyListItemIdentifier?: string | null;
  propertyValue?: TranslatedValue[] | null;
};

type Property = {
  propertyDefinitionIdentifier?: string | null;
  propertyValues?: PropertyValue[] | null;
};

type Asset = {
  identifier: string;
  fileName?: string | null;
  assetType?: string | null;
  status?: string | null;
  created?: string | null;
  version?: number | null;
  parentCategoryIdentifier?: string | null;
  thumbnailUri?: string | null;
  derivationUris?: Record<string, string | null> | null;
  displayProperties?: Record<string, string | null> | null;
  properties?: Property[] | null;
};

type AssetSearchResult = {
  items?: Asset[] | null;
  cursor?: string | null;
  totalCount?: number | null;
};

type SearchResults = { assets?: AssetSearchResult | null };

type Category = {
  identifier: string;
  name?: TranslatedValue[] | null;
  hasSubCategories?: boolean;
  parentCategoryIdentifier?: string | null;
};

type CategorySubtree = Category & { subCategories?: CategorySubtree[] | null };


type AssetDerivation = {
  derivationTypeIdentifier?: string | null;
  fileMimeType?: string | null;
  uri?: string | null;
  downloadUri?: string | null;
  status?: "Pending" | "Processing" | "Finished" | "Failed" | null;
};

type TokenResponse = { access_token: string; expires_in?: number; token_type?: string };

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/**
 * Studio download size -> ordered list of Sharedien derivation types to try.
 * The first derivation that exists and is "Finished" wins.
 * Override per environment with the DERIVATION_MAP runtime option (JSON), e.g.
 * {"thumbnail":["Thumbnail"],"fullres":["Original"]}
 */
const DEFAULT_DERIVATIONS: Record<Media.DownloadType, string[]> = {
  thumbnail: ["Thumbnail", "Screen"],
  mediumres: ["Screen", "screen_large", "Thumbnail"],
  highres: ["screen_large", "Screen", "Print", "Original"],
  fullres: ["Print", "Original"],
  original: ["Original"],
};

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const CATEGORY_CHILDREN_LIMIT = 200;
const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_BROWSER_ID = "assets";

/** Headers for signed storage URLs: make sure no Authorization header reaches storage. */
const SIGNED_URL_HEADERS: Connector.Dictionary = {
  "X-GraFx-Proxy-Exclude-Headers": "Authorization",
};

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

export default class SharedienMediaConnector implements Media.MediaConnector {
  private runtime: Connector.ConnectorRuntimeContext;

  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  private tokenRequest: Promise<string> | null = null;

  /** Cache of resolved folder paths ("/A/B/") -> category identifier. */
  private pathCache: Record<string, string> = {};

  constructor(runtime: Connector.ConnectorRuntimeContext) {
    this.runtime = runtime;
  }

  // -------------------------------------------------------------------------
  // MediaConnector API
  // -------------------------------------------------------------------------

  async query(
    options: Connector.QueryOptions,
    context: Connector.Dictionary
  ): Promise<Media.MediaPage> {
    const pageSize = Number(options.pageSize) || DEFAULT_PAGE_SIZE;
    const filter = (options.filter?.[0] ?? "").trim();
    this.debug(
      `query collection=${options.collection} filter=${filter} pageToken=${options.pageToken} pageSize=${pageSize}`
    );

    // Studio asks for a single item by id (pageSize 1, filter = asset id)
    // before it downloads, e.g. to validate an image variable's value.
    if (pageSize === 1 && !options.collection && filter) {
      return this.queryById(filter, pageSize);
    }

    const rootCategory = stringOption(context["rootCategory"]);
    const folderView = context["folderView"] === true || context["folderView"] === "true";
    const searchTerm = [stringOption(context["searchTerm"]), filter].filter((s) => s).join(" ");

    // Flat search mode (also used for any search in folder view: Studio resets
    // the collection to the root when a search starts).
    if (!folderView || filter) {
      return this.searchAssets({
        term: searchTerm,
        categoryIds: rootCategory ? [rootCategory] : [],
        includeSubCategories: true,
        cursor: options.pageToken || undefined,
        pageSize,
      });
    }

    // Folder view: list sub-categories (first page only) + assets of the folder.
    const segments = toPathSegments(options.collection);
    const categoryId = await this.resolveCategoryPath(rootCategory, segments);
    if (categoryId === null) {
      this.runtime.logError(`Sharedien: folder "${options.collection}" not found`);
      return { pageSize, data: [], links: { nextPage: "" } };
    }

    const folders: Media.Media[] = [];
    if (!options.pageToken) {
      const children = await this.getChildCategories(categoryId);
      const relativePath = toRelativePath(segments);
      for (const c of children) {
        folders.push({
          id: c.identifier,
          name: this.translate(c.name) || c.identifier,
          relativePath,
          type: 1,
          metaData: {},
        });
      }
    }

    // At the (virtual) root with no root category configured there is no
    // folder to search assets in; show only the top-level categories.
    if (!categoryId) {
      return { pageSize, data: folders, links: { nextPage: "" } };
    }

    const assets = await this.searchAssets({
      term: stringOption(context["searchTerm"]),
      categoryIds: [categoryId],
      includeSubCategories: false,
      cursor: options.pageToken || undefined,
      pageSize,
      relativePath: toRelativePath(segments),
    });

    return { ...assets, data: [...folders, ...assets.data] };
  }

  async detail(id: string, context: Connector.Dictionary): Promise<Media.MediaDetail> {
    const asset = await this.getAsset(id);
    const media = this.toMedia(asset, "/");
    const width = numberOption(media.metaData[stringOption(this.runtime.options["WIDTH_PROPERTY"])]);
    const height = numberOption(media.metaData[stringOption(this.runtime.options["HEIGHT_PROPERTY"])]);
    return { ...media, width, height };
  }

  async download(
    id: string,
    previewType: Media.DownloadType,
    intent: Media.DownloadIntent,
    context: Connector.Dictionary
  ): Promise<Connector.ArrayBufferPointer> {
    const candidates = this.derivationCandidates(previewType);
    this.debug(`download id=${id} type=${previewType} intent=${intent} candidates=${candidates.join(",")}`);

    for (const derivationType of candidates) {
      const derivation = await this.getDerivation(id, derivationType);
      const signedUrl = derivation?.uri || derivation?.downloadUri;
      if (!derivation || derivation.status !== "Finished" || !signedUrl) {
        this.debug(`derivation ${derivationType} unavailable (status=${derivation?.status})`);
        continue;
      }

      // Signed storage URL: deliberately fetched WITHOUT an Authorization header.
      const resp = await this.send(signedUrl, { method: "GET", headers: SIGNED_URL_HEADERS });
      if (!resp.ok) {
        throw new ConnectorHttpError(
          resp.status,
          `Sharedien: download of ${derivationType} for asset ${id} failed: ${resp.status} ${resp.statusText}`
        );
      }
      return resp.arrayBuffer;
    }

    throw new ConnectorHttpError(
      404,
      `Sharedien: no usable derivation for asset ${id} (${previewType}); tried ${candidates.join(", ")}`
    );
  }

  getConfigurationOptions(): Connector.ConnectorConfigOptions | null {
    return [
      {
        name: "folderView",
        displayName: "Folder view (browse categories)",
        type: "boolean",
      },
      {
        name: "rootCategory",
        displayName: "Root category ID (optional)",
        type: "text",
        helpText: "Limit browsing and search to this Sharedien category and its sub-categories.",
      },
      {
        name: "searchTerm",
        displayName: "Fixed search term (optional)",
        type: "text",
        helpText: "Always applied in addition to what the user types.",
      },
    ];
  }

  getCapabilities(): Media.MediaConnectorCapabilities {
    return {
      query: true,
      detail: true,
      filtering: true,
      metadata: true,
    };
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  private async queryById(id: string, pageSize: number): Promise<Media.MediaPage> {
    const asset = await this.getAsset(id);
    return { pageSize, data: [this.toMedia(asset, "/")], links: { nextPage: "" } };
  }

  private async searchAssets(args: {
    term: string;
    categoryIds: string[];
    includeSubCategories: boolean;
    cursor?: string;
    pageSize: number;
    relativePath?: string;
  }): Promise<Media.MediaPage> {
    const assetsQuery: Record<string, unknown> = {
      enrichDerivationTypeIdentifiers: ["Thumbnail"],
      // Scope searches to the same Sharedien browser the folders come from.
      browserIdentifier: this.browserId(),
    };
    if (args.term) assetsQuery.term = args.term;
    if (args.cursor) assetsQuery.cursor = args.cursor;
    if (args.categoryIds.length > 0) {
      assetsQuery.categoryFilter = {
        categoryIdentifiers: args.categoryIds,
        includeSubCategories: args.includeSubCategories,
      };
    }

    const result = await this.apiJson<SearchResults>(
      `/api/v15/entities/search?limit=${args.pageSize}`,
      { method: "POST", body: JSON.stringify({ assets: assetsQuery }) }
    );

    const items = result.assets?.items ?? [];
    const nextCursor = result.assets?.cursor ?? "";
    return {
      pageSize: args.pageSize,
      data: items.map((a) => this.toMedia(a, args.relativePath ?? "/")),
      // Only offer a next page when this one was full and the API gave a cursor.
      links: { nextPage: items.length >= args.pageSize && nextCursor ? nextCursor : "" },
    };
  }

  private getAsset(id: string): Promise<Asset> {
    return this.apiJson<Asset>(`/api/v15/assets/${encodeURIComponent(id)}`, { method: "GET" });
  }

  /** Returns null when the derivation does not exist for this asset. */
  private async getDerivation(id: string, derivationType: string): Promise<AssetDerivation | null> {
    const resp = await this.apiFetch(
      `/api/v15/assets/${encodeURIComponent(id)}/derivations/${encodeURIComponent(derivationType)}`,
      { method: "GET" }
    );
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new ConnectorHttpError(
        resp.status,
        `Sharedien: derivation ${derivationType} lookup for asset ${id} failed: ${resp.status} ${resp.statusText}`
      );
    }
    return JSON.parse(resp.text) as AssetDerivation;
  }

  // -------------------------------------------------------------------------
  // Categories (folders)
  // -------------------------------------------------------------------------

  /**
   * Resolves a Studio collection path ("/A/B/") to a Sharedien category id by
   * walking category names from the root. Returns "" for the virtual root when
   * no root category is configured, or null when a segment is not found.
   */
  private async resolveCategoryPath(rootCategory: string, segments: string[]): Promise<string | null> {
    let current = rootCategory; // "" = above the top-level categories
    const walked: string[] = [];

    for (const segment of segments) {
      walked.push(segment);
      const key = `${rootCategory}|${walked.join("/")}`;
      const cached = this.pathCache[key];
      if (cached) {
        current = cached;
        continue;
      }

      const children = await this.getChildCategories(current);
      const match = children.find((c) => this.translate(c.name) === segment);
      if (!match) return null;
      current = match.identifier;
      this.pathCache[key] = current;
    }
    return current;
  }

  /** Direct children of a category; "" returns the top-level categories. */
  private async getChildCategories(categoryId: string): Promise<Category[]> {
    // "" = top level: the first level of the configured Sharedien browser's
    // category tree (e.g. browser "assets" -> root "Asset" -> "Chili Publish").
    // The global GET /categories tree ("root") does not contain the asset
    // categories, so it is not used.
    if (!categoryId) {
      const tree = await this.apiJson<CategorySubtree>(
        `/api/v15/browsers/${encodeURIComponent(this.browserId())}/categories?limit=${CATEGORY_CHILDREN_LIMIT}&langFallback=true`,
        { method: "GET" }
      );
      if (tree.subCategories && tree.subCategories.length > 0) return tree.subCategories;
      if (!tree.hasSubCategories) return [];
      categoryId = tree.identifier;
    }
    // TODO: page through with `cursor` once we know how the API returns it
    // for this endpoint (the response body is a bare array).
    return this.apiJson<Category[]>(
      `/api/v15/categories/${encodeURIComponent(categoryId)}/children?limit=${CATEGORY_CHILDREN_LIMIT}&langFallback=true`,
      { method: "GET" }
    );
  }

  // -------------------------------------------------------------------------
  // Mapping
  // -------------------------------------------------------------------------

  private toMedia(asset: Asset, relativePath: string): Media.Media {
    const fileName = asset.fileName ?? asset.identifier;
    const dot = fileName.lastIndexOf(".");
    return {
      id: asset.identifier,
      name: fileName,
      relativePath,
      type: 0,
      extension: dot > 0 ? fileName.substring(dot + 1).toLowerCase() : undefined,
      metaData: this.toMetadata(asset),
    };
  }

  private toMetadata(asset: Asset): Connector.Dictionary {
    const meta: Connector.Dictionary = {
      assetType: asset.assetType ?? "",
      status: asset.status ?? "",
      created: asset.created ?? "",
      version: asset.version != null ? String(asset.version) : "",
      parentCategory: asset.parentCategoryIdentifier ?? "",
    };

    for (const [key, value] of Object.entries(asset.displayProperties ?? {})) {
      meta[key] = value ?? "";
    }

    for (const p of asset.properties ?? []) {
      if (!p.propertyDefinitionIdentifier) continue;
      const values = (p.propertyValues ?? [])
        .map((v) => this.translate(v.propertyValue) || v.propertyListItemIdentifier || "")
        .filter((v) => v);
      meta[p.propertyDefinitionIdentifier] = values.join(", ");
    }
    return meta;
  }

  /** Picks the value in the configured LANGUAGE, else the first non-empty one. */
  private translate(values: TranslatedValue[] | null | undefined): string {
    if (!values || values.length === 0) return "";
    const lang = this.language();
    const match = values.find((v) => v.dataLanguageIdentifier === lang && v.value);
    return match?.value ?? values.find((v) => v.value)?.value ?? "";
  }

  private language(): string {
    return stringOption(this.runtime.options["LANGUAGE"]) || "en";
  }

  private derivationCandidates(previewType: Media.DownloadType): string[] {
    const raw = stringOption(this.runtime.options["DERIVATION_MAP"]);
    if (raw) {
      try {
        const override = JSON.parse(raw) as Partial<Record<Media.DownloadType, string[]>>;
        const list = override[previewType];
        if (Array.isArray(list) && list.length > 0) return list;
      } catch (e) {
        this.runtime.logError(`Sharedien: DERIVATION_MAP is not valid JSON, using defaults`);
      }
    }
    return DEFAULT_DERIVATIONS[previewType] ?? DEFAULT_DERIVATIONS.thumbnail;
  }

  // -------------------------------------------------------------------------
  // HTTP + auth
  // -------------------------------------------------------------------------

  /** Authenticated call to the Sharedien API. Retries once on 401 with a fresh token. */
  private async apiFetch(path: string, init: Connector.ChiliRequestInit): Promise<Connector.ChiliResponse> {
    const url = `${this.baseUrl()}${path}`;
    const selfManaged = this.isSelfManagedAuth();
    const send = async () => {
      const headers: Connector.Dictionary = {
        Accept: "application/json",
        // Without this header Sharedien returns empty translated values (e.g. category names).
        "X-Data-Languages": this.language(),
        ...(init.headers ?? {}),
      };
      // In GraFx-managed mode the proxy adds Authorization itself.
      if (selfManaged) headers["Authorization"] = `Bearer ${await this.getToken()}`;
      if (init.body) headers["Content-Type"] = "application/json";
      return this.send(url, { ...init, headers });
    };

    let resp = await send();
    if (resp.status === 401 && selfManaged) {
      this.debug(`401 from ${path}, refreshing token`);
      this.accessToken = null;
      resp = await send();
    }
    return resp;
  }

  private async apiJson<T>(path: string, init: Connector.ChiliRequestInit): Promise<T> {
    const resp = await this.apiFetch(path, init);
    if (!resp.ok) {
      throw new ConnectorHttpError(
        resp.status,
        `Sharedien: ${init.method ?? "GET"} ${path} failed: ${resp.status} ${resp.statusText}`
      );
    }
    return JSON.parse(resp.text) as T;
  }

  /** Returns a cached Bearer token, requesting a new one via the password grant when needed. */
  private async getToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessTokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) {
      return this.accessToken;
    }
    // Share one in-flight token request between concurrent calls.
    if (!this.tokenRequest) {
      this.tokenRequest = this.requestToken().finally(() => {
        this.tokenRequest = null;
      });
    }
    return this.tokenRequest;
  }

  private async requestToken(): Promise<string> {
    const o = this.runtime.options;
    const tokenUrl = requiredOption(o, "TOKEN_URL");
    const form: Record<string, string> = {
      grant_type: "password",
      username: requiredOption(o, "USERNAME"),
      password: requiredOption(o, "PASSWORD"),
      // Client id in the body instead of a Basic header (Sharedien accepts both;
      // this avoids relying on btoa in the connector runtime).
      client_id: stringOption(o["CLIENT_ID"]) || "sharedien-api",
    };
    const scope = stringOption(o["SCOPE"]);
    if (scope) form.scope = scope;

    const body = Object.entries(form)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");

    const resp = await this.send(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    });

    if (!resp.ok) {
      // Never log the request body: it contains the password.
      throw new ConnectorHttpError(
        resp.status,
        `Sharedien: token request failed: ${resp.status} ${resp.statusText} ${safeOAuthError(resp.text)}`
      );
    }

    const token = JSON.parse(resp.text) as TokenResponse;
    if (!token.access_token) {
      throw new ConnectorHttpError(500, "Sharedien: token response has no access_token");
    }
    this.accessToken = token.access_token;
    this.accessTokenExpiresAt = Date.now() + (Number(token.expires_in) || 3600) * 1000;
    return token.access_token;
  }

  /**
   * Single exit point for HTTP. DEV_PROXY_URL (local debugging only, see
   * dev/cors-proxy.mjs) prefixes every URL; leave it empty in GraFx.
   */
  private send(url: string, init: Connector.ChiliRequestInit): Promise<Connector.ChiliResponse> {
    const proxy = stringOption(this.runtime.options["DEV_PROXY_URL"]).replace(/\/+$/, "");
    return this.runtime.fetch(proxy ? `${proxy}/${url}` : url, init);
  }

  /** Self-managed token only when all of TOKEN_URL, USERNAME and PASSWORD are set (local debugging). */
  private isSelfManagedAuth(): boolean {
    const o = this.runtime.options;
    return !!(stringOption(o["TOKEN_URL"]) && stringOption(o["USERNAME"]) && stringOption(o["PASSWORD"]));
  }

  private browserId(): string {
    return stringOption(this.runtime.options["BROWSER_ID"]) || DEFAULT_BROWSER_ID;
  }

  private baseUrl(): string {
    return requiredOption(this.runtime.options, "BASE_URL").replace(/\/+$/, "");
  }

  private debug(msg: string) {
    if (this.runtime.options["DEBUG"]) {
      this.runtime.logError(`[Sharedien] ${msg}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stringOption(value: string | boolean | number | undefined | null): string {
  return value === undefined || value === null ? "" : String(value).trim();
}

function numberOption(value: string | boolean | number | undefined): number | undefined {
  const n = Number(value);
  return value !== undefined && value !== "" && !isNaN(n) ? n : undefined;
}

function requiredOption(options: Connector.Dictionary, name: string): string {
  const value = stringOption(options[name]);
  if (!value) {
    throw new ConnectorHttpError(500, `Sharedien: runtime option ${name} is not configured`);
  }
  return value;
}

/** Extracts only the OAuth "error" code from a token error response. */
function safeOAuthError(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: string };
    return parsed.error ? `(${parsed.error})` : "";
  } catch {
    return "";
  }
}

function toPathSegments(collection?: string | null): string[] {
  return (collection ?? "").split("/").filter((s) => s.length > 0 && s !== "..");
}

function toRelativePath(segments: string[]): string {
  return segments.length === 0 ? "/" : `/${segments.join("/")}/`;
}
