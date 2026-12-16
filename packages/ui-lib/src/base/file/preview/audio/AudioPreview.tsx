import type { IFileItemInner } from '../FilePreviewContext';

interface IAudioPreview extends IFileItemInner {}

export const AudioPreview = (props: IAudioPreview) => {
  const { src, name, downloadUrl } = props;
  return (
    // No placeholder <track>: Safari waits for a default caption track before it plays, and one
    // without a src never loads, so playback stays at 0:00.
    // oxlint-disable-next-line jsx-a11y/media-has-caption
    <audio className="max-h-full max-w-full" controls src={src}>
      {downloadUrl && (
        <a href={downloadUrl} download={name}>
          Download audio
        </a>
      )}
    </audio>
  );
};
