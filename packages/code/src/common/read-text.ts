// A text file that people edit: some editors put a byte order mark in front, which is no part of the text.
import fs from "node:fs";

/** The text of a UTF-8 file, without a byte order mark. Throws the file system's error. */
export const readText = (file: string): string => fs.readFileSync(file, "utf8").replace(/^\ufeff/, "");
