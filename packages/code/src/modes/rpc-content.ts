// What a message of --rpc says: its text, and pictures beside it.
import type { ImageBlock } from "@pure-agent/ai";
import type { RpcMessage } from "./rpc-requests.js";

const KINDS = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MOST = 20;
/** Characters of base64 in one picture: 5 MB, the least that a provider takes. */
const LARGEST = 5 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function imagesOf(msg: RpcMessage): ImageBlock[] {
  if (msg.images === undefined) return [];
  if (!Array.isArray(msg.images) || msg.images.length > MOST) throw new Error(`"images" takes a list of at most ${MOST} pictures`);
  return msg.images.map((image: unknown) => {
    const { media_type, data } = (typeof image === "object" && image !== null ? image : {}) as Record<string, unknown>;
    if (typeof media_type !== "string" || !KINDS.includes(media_type)) throw new Error(`a picture needs a "media_type": ${KINDS.join(", ")}`);
    if (typeof data !== "string" || !BASE64.test(data)) throw new Error('a picture needs its bytes in base64 as "data"');
    if (data.length > LARGEST) throw new Error("a picture is larger than 5 MB in base64");
    return { type: "image", source: { type: "base64", media_type, data } };
  });
}

/** What a message says. Throws, with words for the client, when it says nothing or a picture can't be sent. */
export function contentOf(msg: RpcMessage): { text: string; images: ImageBlock[] } {
  const images = imagesOf(msg);
  const text = msg.content ?? "";
  if (typeof text !== "string" || !(text.trim() || images.length)) throw new Error(`${String(msg.type)} needs a non-empty string "content"`);
  return { text, images };
}
