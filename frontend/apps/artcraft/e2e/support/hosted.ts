// AUTHORED-BY Claude Opus 5.6
import { API_HOST, CDN_HOST } from "./hosts.mjs";
import { picture } from "./pictures.js";

/** A request as either side of the app makes it: the page, or the shell on the page's behalf. */
export interface HostedRequest {
  method: string;
  url: URL;
  contentType: string;
  body: Buffer;
}
export interface HostedAnswer {
  status: number;
  contentType: string;
  body: Buffer;
}

interface Item {
  token: string;
  kind: "image" | "scene_json";
  title: string | null;
  fileName: string | null;
  extension: string;
  bytes: Buffer;
  createdAt: string;
  updatedAt: string;
}

const user = {
  user_token: "U:E2EARTIST000",
  username: "marie",
  display_name: "Marie",
  gravatar_hash: "0".repeat(32),
  default_avatar: { image_index: 1, color_index: 1 },
};

/** What `/v1/session` and the shell's session command say about the one artist who has an account here. */
export const sessionUser = {
  ...user,
  core_info: user,
  email_gravatar_hash: user.gravatar_hash,
  onboarding: { email_not_set: false, email_not_confirmed: false, password_not_set: false, username_not_customized: false },
  can_access_studio: true,
  maybe_feature_flags: [],
  fakeyou_plan: "free",
  storyteller_stream_plan: "free",
};

const json = (value: unknown, status = 200): HostedAnswer => ({
  status,
  contentType: "application/json",
  body: Buffer.from(JSON.stringify(value)),
});

/**
 * A stand-in for ArtCraft's hosted API and its media host, for one artist who is signed in. It keeps
 * that account's library in memory; what it does not know it answers with a bare success.
 */
export class HostedArtCraft {
  private items: Item[] = [];
  private made = 0;

  /** Pictures the artist made before the story starts, oldest first. */
  seedLibrary(count: number): string[] {
    return Array.from({ length: count }, (_, i) => this.add({ title: `Earlier picture ${i + 1}`, at: new Date(Date.UTC(2026, 9, 1 + i, 9)) }).token);
  }

  /** What a finished generation leaves in the library. */
  addPicture(title: string | null = null) {
    const item = this.add({ title });
    return { token: item.token, url: this.urlOf(item) };
  }

  /** An item whose file is no picture, whatever ArtCraft calls it. */
  addUnknownFile(title: string): void {
    this.add({ title, bytes: Buffer.from("neither a picture nor a video") });
  }

  tokens(): string[] {
    return this.items.map((item) => item.token);
  }

  remove(token: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.token !== token);
    return this.items.length < before;
  }

  handle(request: HostedRequest): HostedAnswer {
    return request.url.hostname === CDN_HOST ? this.media(request) : this.api(request);
  }

  private add({ title, at = new Date(), kind = "image", bytes, fileName = null, extension = ".png" }: { title: string | null; at?: Date } & Partial<Item>): Item {
    const n = ++this.made;
    const item: Item = {
      token: `m_e2e${String(n).padStart(8, "0")}`,
      kind,
      title,
      fileName,
      extension,
      bytes: bytes ?? picture(n),
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    };
    this.items.push(item);
    return item;
  }

  private urlOf(item: Item): string {
    // A saved scene keeps its token and gets new bytes, so its address changes with it.
    return `https://${CDN_HOST}/media/${item.token}/${Date.parse(item.updatedAt)}${item.extension}`;
  }

  private media({ url }: HostedRequest): HostedAnswer {
    const item = this.items.find(({ token }) => token === url.pathname.split("/").at(-2));
    if (!item) return { status: 404, contentType: "text/plain", body: Buffer.alloc(0) };
    return { status: 200, contentType: item.kind === "image" ? "image/png" : "application/json", body: item.bytes };
  }

  private api({ method, url, contentType, body }: HostedRequest): HostedAnswer {
    const path = url.pathname;
    const last = path.split("/").pop() ?? "";
    const find = (token: string) => this.items.find((item) => item.token === token);

    if (path === "/v1/session") return json({ success: true, logged_in: true, user: sessionUser });

    if (method === "POST" && path.startsWith("/v1/media_files/rename/")) {
      const item = find(last);
      if (!item) return json({ success: false }, 404);
      item.title = (JSON.parse(body.toString()) as { name: string }).name;
      return json({ success: true });
    }
    if (method === "POST" && path.startsWith("/v1/media_files/upload/")) {
      const form = parseForm(body, contentType);
      if (!form.file) return json({ success: false }, 400);
      if (path.includes("/saved_scene/")) {
        const scene = find(last);
        if (!scene) return json({ success: false }, 404);
        scene.bytes = form.file.bytes;
        scene.updatedAt = new Date().toISOString();
        return json({ success: true, media_file_token: scene.token });
      }
      const scene = path.endsWith("/new_scene");
      const item = this.add({
        title: form.fields.get("maybe_title") ?? null,
        kind: scene ? "scene_json" : "image",
        bytes: form.file.bytes,
        fileName: form.file.name,
        extension: scene ? ".json" : (/\.[a-z0-9]+$/i.exec(form.file.name)?.[0] ?? ".png"),
      });
      return json({ success: true, media_file_token: item.token });
    }
    if (path === "/v1/media_files/batch") {
      const wanted = url.searchParams.getAll("tokens");
      return json({ success: true, media_files: this.items.filter((item) => wanted.includes(item.token)).map(this.describe) });
    }
    if (path.startsWith("/v1/media_files/file/")) {
      const item = find(last);
      if (!item) return json({ success: false }, 404);
      if (method === "DELETE") return json({ success: this.remove(last) });
      return json({ success: true, media_file: this.describe(item) });
    }
    if (path === "/v1/media_files/project/list") {
      const type = url.searchParams.get("filter_project_type");
      const scenes = !type || type === "scene_3d" ? this.items.filter((item) => item.kind === "scene_json") : [];
      return json({ success: true, results: scenes.map(this.describe), pagination: { maybe_next: null, maybe_previous: null } });
    }
    if (path.startsWith("/v1/media_files/list/user/")) {
      const classes = url.searchParams.get("filter_media_classes")?.split(",");
      const category = url.searchParams.get("filter_engine_categories");
      const results = this.items
        .map(this.describe)
        .filter((item) => (category ? category === "scene" && item.media_type === "scene_json" : item.media_type !== "scene_json"))
        .filter((item) => !classes || classes.includes(item.media_class))
        .reverse();
      return json({ success: true, results, pagination: { current_page: 0, total_page_count: 1 } });
    }
    return json({ success: true });
  }

  private describe = (item: Item) => {
    const url = this.urlOf(item);
    const scene = item.kind === "scene_json";
    return {
      token: item.token,
      media_type: item.kind,
      media_class: scene ? "project" : "image",
      ...(scene ? { project_type: "scene_3d" } : {}),
      maybe_animation_type: null,
      maybe_engine_extension: null,
      maybe_batch_token: null,
      maybe_original_filename: item.fileName,
      maybe_creator_user: user,
      maybe_prompt_token: null,
      origin: { origin_category: "inference", product_category: "text_to_image", maybe_model: null },
      origin_category: "inference",
      origin_product_category: "text_to_image",
      maybe_origin_model_type: null,
      maybe_origin_model_token: null,
      maybe_duration_millis: null,
      maybe_style_name: null,
      public_bucket_path: new URL(url).pathname,
      public_bucket_url: url,
      media_links: { cdn_url: url, maybe_thumbnail_template: url.replace("/media/", "/thumb/{WIDTH}/"), maybe_video_previews: null },
      cover_image: { maybe_cover_image_public_bucket_path: null, default_cover: { image_index: 0, color_index: 0 } },
      creator_set_visibility: "private",
      maybe_title: item.title,
      maybe_text_transcript: null,
      stats: { positive_rating_count: 0, bookmark_count: 0 },
      maybe_model_weight_info: null,
      created_at: item.createdAt,
      updated_at: item.updatedAt,
    };
  };
}

export const isHostedHost = (host: string): boolean => host === API_HOST || host === CDN_HOST;

function parseForm(body: Buffer, contentType: string) {
  const fields = new Map<string, string>();
  let file: { name: string; bytes: Buffer } | undefined;
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  const mark = boundary && Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  for (let at = mark ? body.indexOf(mark) : -1; mark && at >= 0; ) {
    const headEnd = body.indexOf("\r\n\r\n", at);
    const next = body.indexOf(mark, at + mark.length);
    if (headEnd < 0 || next < 0) break;
    const head = body.subarray(at + mark.length, headEnd).toString();
    const content = body.subarray(headEnd + 4, next - 2);
    const fileName = /filename="([^"]*)"/.exec(head)?.[1];
    const name = /[; ]name="([^"]*)"/.exec(head)?.[1];
    if (fileName !== undefined) file = { name: fileName, bytes: Buffer.from(content) };
    else if (name) fields.set(name, content.toString());
    at = next;
  }
  return { fields, file };
}
