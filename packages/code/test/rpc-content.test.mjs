// What a message of `pure --rpc` may say (modes/rpc-content.ts): the checks on its pictures.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { contentOf } from "../dist/modes/rpc-content.js";

const starts = {
  "image/png": "\x89PNG\r\n\x1a\n",
  "image/jpeg": "\xff\xd8\xff\xe0",
  "image/gif": "GIF89a",
  "image/webp": "RIFF\x10\x00\x00\x00WEBPVP8 ",
};
/** A picture of `size` characters of base64, a multiple of 4. */
const picture = (media_type, size = 64) => ({
  media_type,
  data: Buffer.from(starts[media_type].padEnd((size / 4) * 3, "x"), "latin1").toString("base64"),
});
const said = (images) => contentOf({ type: "prompt", content: "x", images });
const MB = 1024 * 1024;

describe("pictures of a message", () => {
  test("each kind is taken when its bytes start as that kind does, and refused under another name (#265)", () => {
    for (const media_type of Object.keys(starts)) {
      const { data } = picture(media_type);
      assert.deepEqual(said([{ media_type, data }]).images, [{ type: "image", source: { type: "base64", media_type, data } }]);
      const other = media_type === "image/png" ? "image/jpeg" : "image/png";
      assert.throws(() => said([{ media_type: other, data }]), { message: `a picture is not ${other}` });
    }
  });

  test("base64 that is cut is refused (#265)", () => {
    const { media_type, data } = picture("image/png");
    assert.throws(() => said([{ media_type, data: data.slice(0, -1) }]), /in base64/);
  });

  test("at most 20 pictures, of 5 MB each and 20 MB together (#265)", () => {
    const small = picture("image/png");
    assert.equal(said(Array(20).fill(small)).images.length, 20);
    assert.throws(() => said(Array(21).fill(small)), /at most 20 pictures/);
    const large = picture("image/png", 5 * MB);
    assert.equal(said(Array(4).fill(large)).images.length, 4);
    assert.throws(() => said([picture("image/png", 5 * MB + 4)]), /larger than 5 MB/);
    assert.throws(() => said([...Array(4).fill(large), small]), /larger than 20 MB together/);
  });
});
