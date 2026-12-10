export type MediaDescriptor = {
  mediaId: string;
  magnetURI: string;
  filename: string;
  sizeBytes: number;
  /** The sharer's own check found no audio track; the room shows it as a note. */
  silent?: boolean;
};

