import { createContext, useContext, useEffect, useState } from "react";
const Context = createContext<any>({});
export function NavigationProvider({ children }: any) {
  const [activity, setActivity] = useState<any>({});
  useEffect(() => {
    const listener = (event: any) => setActivity(event.detail || {});
    addEventListener("omniseed:ui-activity", listener);
    return () => removeEventListener("omniseed:ui-activity", listener);
  }, []);
  return <Context.Provider value={activity}>{children}</Context.Provider>;
}
export function useNavigationLabels(): Record<string, string> {
  return {
    chat: "Conversation",
    work: "Work",
    calendar: "Calendar",
    artifacts: "Documents",
    contracts: "Contracts",
    context: "Contracts",
    browser: "Browser",
    settings: "Settings",
    admin: "Admin",
  };
}
export function NavigationActivity({ itemId }: any) {
  const activity = useContext(Context);
  return activity.itemId === itemId ? (
    <span className="nav-dot" aria-label="Working" />
  ) : null;
}
export function NavigationSyncNotice() {
  return null;
}
