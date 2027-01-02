let currentWorkspace = "";

export function setWorkspace(path) {
  currentWorkspace = typeof path === "string" ? path : "";
}

export function getWorkspace() {
  return currentWorkspace;
}

export function guardedUrl(route, path, token, workspace = currentWorkspace) {
  const ws = typeof workspace === "string" ? workspace : "";
  return `/${route}?token=${encodeURIComponent(token)}&path=${encodeURIComponent(path)}${ws ? `&workspace=${encodeURIComponent(ws)}` : ""}`;
}

export function mediaUrl(path, token, workspace = currentWorkspace) {
  return guardedUrl("media", path, token, workspace);
}

export function downloadUrl(path, token, workspace = currentWorkspace) {
  return guardedUrl("download", path, token, workspace);
}

export function imageUrl(path, token, workspace = currentWorkspace) {
  return guardedUrl("image", path, token, workspace);
}

export function fileUrl(path, token, workspace = currentWorkspace) {
  return guardedUrl("file", path, token, workspace);
}
