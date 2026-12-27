// What a message of --rpc says: its text, and pictures beside it.
import type { ImageBlock } from "@pure-agent/ai";
import type { RpcMessage } from "./rpc-message.js";

/** Pictures in one message. The Claude API takes only smaller ones when a request has more. */
const MOST = 20;
/** Characters of base64 in one picture: 5 MB, as Amazon Bedrock takes, the least of the providers that say. */
const LARGEST = 5 * 1024 * 1024;
/** The same for all pictures of a message together. A request holds those of earlier messages too, and has a limit of its own. */
const LARGEST_TOGETHER = 20 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Whether `data` is bytes in base64, padded, and not empty. */
export const isBase64 = (data: string): boolean => data.length % 4 === 0 && BASE64.test(data);
/** How the bytes of each kind start, as Latin-1 text. */
const STARTS: Record<string, RegExp> = {
  "image/png": /^\x89PNG\r\n\x1a\n/,
  "image/jpeg": /^\xff\xd8\xff/,
  "image/gif": /^GIF8[79]a/,
  "image/webp": /^RIFF[\s\S]{4}WEBP/,
};
const KINDS = Object.keys(STARTS);

function imagesOf(msg: RpcMessage): ImageBlock[] {
  if (msg.images === undefined) return [];
  if (!Array.isArray(msg.images) || msg.images.length > MOST) throw new Error(`"images" takes a list of at most ${MOST} pictures`);
  let together = 0;
  return msg.images.map((image: unknown) => {
    const { media_type, data } = (typeof image === "object" && image !== null ? image : {}) as Record<string, unknown>;
    if (typeof media_type !== "string" || !KINDS.includes(media_type)) throw new Error(`a picture needs a "media_type": ${KINDS.join(", ")}`);
    if (typeof data !== "string") throw new Error('a picture needs its bytes in base64 as "data"');
    if (data.length > LARGEST) throw new Error("a picture is larger than 5 MB in base64");
    if ((together += data.length) > LARGEST_TOGETHER) throw new Error("the pictures are larger than 20 MB together in base64");
    if (!isBase64(data)) throw new Error('a picture needs its bytes in base64 as "data"');
    // The provider would refuse it, and it would refuse the conversation from then on: the picture stays in it.
    if (!STARTS[media_type]!.test(Buffer.from(data.slice(0, 16), "base64").toString("latin1"))) throw new Error(`a picture is not ${media_type}`);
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
