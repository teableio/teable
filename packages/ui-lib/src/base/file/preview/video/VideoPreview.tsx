import { useEffect, useRef } from 'react';
import type { IFileItemInner } from '../FilePreviewContext';

interface IVideoPreview extends IFileItemInner {}

export const VideoPreview = (props: IVideoPreview) => {
  const { src, name, downloadUrl } = props;
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.load();
    }
  }, [src]);

  return (
    // No placeholder <track>: Safari waits for a default caption track before it plays, and one
    // without a src never loads, so playback stays at 0:00.
    // oxlint-disable-next-line jsx-a11y/media-has-caption
    <video ref={videoRef} className="max-h-full max-w-full" controls>
      <source src={src} type="video/webm" />
      <source src={src} type="video/mp4" />
      {downloadUrl && (
        <a href={downloadUrl} download={name}>
          MP4
        </a>
      )}
      {downloadUrl && (
        <a href={downloadUrl} download={name}>
          WEBM
        </a>
      )}
    </video>
  );
};
