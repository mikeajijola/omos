export type UIIcon =
  | "chat"
  | "browser"
  | "work"
  | "calendar"
  | "artifacts"
  | "contracts"
  | "context"
  | "admin"
  | "settings";
export type UIRecord =
  | {
      id: string;
      type: "shell";
      brand: string;
      subtitle: string;
      chatEnabled: boolean;
      recentConversations: boolean;
    }
  | {
      id: string;
      type: "navigation";
      itemId: UIIcon;
      icon: UIIcon;
      label?: string;
      href: string;
      order: number;
      group: "primary" | "utility";
    }
  | { id: string; type: "page"; path: string; root: string; title: string }
  | { id: string; type: "redirect"; path: string; destination: string }
  | {
      id: string;
      type: "component";
      renderer: string;
      props: Record<string, unknown>;
    }
  | { id: string; type: "layout"; children: string[]; layout: string }
  | {
      id: string;
      type: "template";
      nodes: Record<
        string,
        {
          enabled?: boolean;
          props: Record<string, string>;
          children: ({ text: string } | { slot: number })[];
        }
      >;
    }
  | {
      id: string;
      type: "configuration";
      name: string;
      prompts?: {
        icon: "Zap" | "TrendingUp" | "Layers3" | "FileText";
        label: string;
        description: string;
        text: string;
      }[];
    };
export interface UIProjection {
  rendererVersion: string;
  records: { value: UIRecord }[];
}
export function resolveUIRoute(records: UIRecord[], path: string) {
  for (const route of records.filter((r) => r.type === "page")) {
    const keys: string[] = [];
    const pattern = route.path
      .split("/")
      .map((part) =>
        part.startsWith(":")
          ? (keys.push(part.slice(1)), "([^/]+)")
          : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("/");
    const match = path.match(new RegExp("^" + pattern + "/?$"));
    if (match)
      return {
        route,
        params: Object.fromEntries(keys.map((key, i) => [key, match[i + 1]])),
      };
  }
  return null;
}
