export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 4;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

// The daemon checks again, and by content; this is only so a bad paste is refused before anything is read or sent.
export function checkImages(have: readonly File[], incoming: readonly File[]): { accepted: File[]; problem: string | null } {
  const accepted: File[] = [];
  let problem: string | null = null;
  for (const f of incoming) {
    if (!TYPES.includes(f.type)) problem = "Only png, jpeg, gif and webp images can be attached.";
    else if (f.size > MAX_IMAGE_BYTES) problem = `An image can be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`;
    else if (have.length + accepted.length >= MAX_IMAGES) problem = `At most ${MAX_IMAGES} images go with one message.`;
    else accepted.push(f);
  }
  return { accepted, problem };
}

export const imageFilesOf = (data: DataTransfer | null): File[] => [...(data?.files ?? [])].filter((f) => f.type.startsWith("image/"));

export const toBase64 = (f: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
