export type AvatarFile = {
  bytes: Uint8Array;
  mime: "image/webp" | "image/jpeg";
};

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

/**
 * Center-crop to a square and scale to 256×256. Prefer WebP, then JPEG,
 * and step the quality down until the file is about 100 KB.
 */
export async function renderSquareAvatar(file: File): Promise<AvatarFile> {
  if (file.size > 8_000_000) throw new Error("Choose an image under 8 MB");
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    if (side < 1) throw new Error("That image is empty");
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Couldn't read that image");
    const sx = Math.floor((bitmap.width - side) / 2);
    const sy = Math.floor((bitmap.height - side) / 2);
    context.drawImage(bitmap, sx, sy, side, side, 0, 0, 256, 256);
    let mime: AvatarFile["mime"] = "image/webp";
    let quality = 0.86;
    let blob = await canvasBlob(canvas, "image/webp", quality);
    if (!blob || blob.type !== "image/webp") {
      mime = "image/jpeg";
      blob = await canvasBlob(canvas, "image/jpeg", quality);
    }
    while (blob && blob.size > 100_000 && quality > 0.45) {
      quality = Math.round((quality - 0.12) * 100) / 100;
      const next = await canvasBlob(canvas, mime, quality);
      if (!next) break;
      blob = next;
    }
    if (!blob) throw new Error("Couldn't prepare that image");
    if (blob.size > 200_000) throw new Error("That image is still too large");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes, mime: blob.type === "image/jpeg" ? "image/jpeg" : "image/webp" };
  } finally {
    bitmap.close();
  }
}
