// Only local File objects are accepted. No URL or configuration is decoded from a scene.
export function isLocalVideoFile(file: File) {
  return /\.(mp4|webm)$/i.test(file.name) && file.size > 0 && file.size <= 64 * 1024 * 1024;
}

export function openLocalVideoFile(file: File, host: HTMLElement, className: string) {
  const video = host.ownerDocument.createElement("video");
  const url = URL.createObjectURL(file);
  video.loop = video.muted = video.playsInline = true;
  video.setAttribute("aria-hidden", "true");
  video.className = className;
  video.src = url;
  host.append(video);
  return {
    video,
    dispose() {
      video.onerror = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
      URL.revokeObjectURL(url);
    },
  };
}
