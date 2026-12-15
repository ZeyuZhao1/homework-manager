export const macosWorkspaceVisibility = 'homeworkbook:macos-window-visibility'

export function workspaceIsVisible() {
  return !document.hidden && document.documentElement.dataset.macosWindowHidden !== 'true'
}
