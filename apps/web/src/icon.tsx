export type IconName =
  | "activity" | "alert" | "calendar" | "mail" | "mic" | "arrow" | "back" | "sysmate" | "book" | "bot" | "chart" | "chat" | "check"
  | "chevron" | "clock" | "close" | "cpu" | "bell" | "download" | "edit" | "eraser" | "expand" | "gear" | "shrink" | "plug" | "trash" | "file" | "folder" | "globe" | "home" | "lock"
  | "logout" | "menu" | "play" | "plus" | "refresh" | "search" | "send" | "spark" | "stop" | "sun"
  | "terminal" | "users" | "bolt" | "work" | "memory" | "skills" | "mcp" | "heartbeat" | "backup" | "keyboard" | "voice" | "accounts" | "summarizer" | "models" | "paint" | "copy" | "server" | "layers" | "ticket";

export function Icon({ name, class: className }: { name: IconName; class?: string }) {
  return (
    <svg class={className ? `icon ${className}` : "icon"} aria-hidden="true">
      <use href={`/icons.svg#i-${name}`} />
    </svg>
  );
}
