export type MediaFile = {
  kind: "image" | "audio";
  mimeType: string;
  filename: string;
  bytes: Buffer;
};
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

export class MediaValidationError extends Error {}

/** Admit a small explicit set of image/audio formats, never executable/HTML/SVG data. */
export function validateMediaFile(bytes: Buffer, claimedType: string, filename: string): MediaFile {
  const mimeType = claimedType.toLowerCase().split(";")[0]!.trim();
  const header = bytes.subarray(0, 32);
  const valid =
    mimeType === "image/png"
      ? header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mimeType === "image/jpeg"
        ? header[0] === 255 && header[1] === 216 && header[2] === 255
        : mimeType === "audio/ogg"
          ? header.subarray(0, 4).toString() === "OggS" &&
            bytes.subarray(0, 512).includes(Buffer.from("OpusHead"))
          : mimeType === "audio/mpeg"
            ? header.subarray(0, 3).toString() === "ID3" ||
              (header[0] === 255 && ((header[1] ?? 0) & 224) === 224)
            : mimeType === "audio/mp4"
              ? header.subarray(4, 8).toString() === "ftyp"
              : mimeType === "audio/aac"
                ? header[0] === 255 && ((header[1] ?? 0) & 246) === 240
                : mimeType === "audio/amr"
                  ? header.subarray(0, 6).toString() === "#!AMR\n"
                  : false;
  const maximum = mimeType.startsWith("image/") ? 5 * 1024 * 1024 : MAX_MEDIA_BYTES;
  if (!bytes.length || bytes.length > maximum || !valid)
    throw new MediaValidationError(
      "Formato de imagen/audio inválido o tamaño excedido (imagen 5 MiB; audio 10 MiB).",
    );
  const clean = filename
    .replaceAll("\\", "/")
    .split("/")
    .pop()!
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
    .slice(0, 160);
  return {
    kind: mimeType.startsWith("image/") ? "image" : "audio",
    mimeType,
    filename: clean || "adjunto",
    bytes,
  };
}

export function detectMediaFile(bytes: Buffer, filename = "adjunto"): MediaFile {
  for (const mime of [
    "image/png",
    "image/jpeg",
    "audio/ogg",
    "audio/mpeg",
    "audio/mp4",
    "audio/aac",
    "audio/amr",
  ]) {
    try {
      return validateMediaFile(bytes, mime, filename);
    } catch {}
  }
  throw new MediaValidationError("El archivo recibido no es una imagen o audio admitido.");
}
