export const VIDEO_EXTENSIONS = /\.(mp4|m4v|webm|ogv|mov|mkv)$/i;

/**
 * Which file in a torrent to play. The exact name the chalet chose wins; otherwise
 * the first thing that looks like video; otherwise the first file, because a torrent
 * with one oddly named file is more likely the film than nothing at all.
 */
export function pickPlayableFile<T extends { name: string }>(files: readonly T[], preferred: string): T | null {
  return files.find((file) => file.name === preferred) ?? files.find((file) => VIDEO_EXTENSIONS.test(file.name)) ?? files[0] ?? null;
}
