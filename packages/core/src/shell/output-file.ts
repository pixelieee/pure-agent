// The file that a background command's output goes to, for whoever wants all of it: the model gets parts.
import fs from "node:fs";
import path from "node:path";

/** Characters that go into one file: a command that prints without end must not fill the disk. */
const FILE_MAX = 50_000_000;

/** An output file being written. A disk that is full or gone ends the file, never the command. */
export class OutputFile {
  private left = FILE_MAX;
  private broken = false;

  private constructor(
    readonly path: string,
    private readonly stream: fs.WriteStream,
  ) {
    stream.on("error", () => (this.broken = true));
  }

  /** Create `<dir>/<id>.txt`, readable by this user only; undefined when that is not possible. */
  static create(dir: string, id: string): OutputFile | undefined {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${id}.txt`);
      return new OutputFile(file, fs.createWriteStream(file, { fd: fs.openSync(file, "wx", 0o600) }));
    } catch {
      return undefined;
    }
  }

  add(text: string): void {
    if (!text || this.broken || this.left <= 0) return;
    this.stream.write(text.length <= this.left ? text : text.slice(0, this.left));
    this.left -= text.length;
    if (this.left <= 0) this.stream.write(`\n[this file stops here, after ${FILE_MAX.toLocaleString("en-US")} characters]\n`);
  }

  /** Settles once all of it is on the disk, or cannot be. */
  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.stream.closed) return resolve();
      this.stream.once("close", resolve);
      this.stream.end();
    });
  }
}
