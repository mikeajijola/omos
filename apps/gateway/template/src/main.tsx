import React from "react";
import "./components/admin/admin.css";
import "./components/native/native.css";
import { createRoot } from "react-dom/client";
import { AppShell } from "./components/layout/app-shell";
import { WorkExperience } from "./components/admin/work-experience";
import { UIActivity } from "./components/native/ui-activity";
import { ContractsPage } from "./components/native/contracts-page";
import { Settings } from "./components/native/settings";
import { Browser } from "./components/native/browser";
import { Calendar } from "./components/native/calendar";
import { AdminConsole } from "./components/native/admin-console";
import { hostFetch, usePathname, notify, bootstrap } from "./bridge/client";
import work from "./lib/ui/work-seeds.json";
(globalThis as any).fetch = hostFetch;
function App() {
  React.useEffect(() => notify("ready", {}), []);
  const path = usePathname(),
    [kind, id] = path.slice(1).split("/");
  const surfaceMode = (bootstrap as any)?.surfaceMode;
  const adminHostConfigured = Boolean((bootstrap as any)?.adminHostConfigured);
  if (surfaceMode === "admin") {
    const adminTab = (kind === "admin" ? id : kind) || undefined;
    return <AdminConsole standalone initialTab={adminTab} />;
  }
  let page = null;
  if (kind === "work" || kind === "artifacts" || kind === "documents") {
    const workSection = kind === "work" ? "work" : "artifacts";
    page = (
      <WorkExperience
        section={workSection}
        id={id}
        bindings={(work as any)[workSection]}
      />
    );
  } else if (kind === "contracts" || kind === "context")
    page = <ContractsPage />;
  else if (kind === "browser") page = <Browser />;
  else if (kind === "calendar") page = <Calendar />;
  else if (kind === "admin") {
    page = adminHostConfigured ? (
      <div className="admin-page admin-console-page">
        <section className="admin-panel admin-console-restricted" role="status">
          <h1>Not found</h1>
          <p>
            The Fleet Admin Console is hosted on the dedicated company admin
            origin and is not available inside the employee workspace.
          </p>
        </section>
      </div>
    ) : (
      <AdminConsole initialTab={id} />
    );
  } else if (kind === "settings")
    page = <Settings section={id || "workspace"} />;
  return (
    <>
      <AppShell>{page}</AppShell>
      <UIActivity />
    </>
  );
}
class Boundary extends React.Component<any, { error: string }> {
  state = { error: "" };
  static getDerivedStateFromError(e: Error) {
    return { error: e.message };
  }
  componentDidCatch(e: Error) {
    notify("render_error", { message: e.message });
  }
  render() {
    return this.state.error ? (
      <p role="alert">
        This preview could not render. Your saved interface and agent are still
        available through recovery.
      </p>
    ) : (
      this.props.children
    );
  }
}
createRoot(document.getElementById("root")!).render(
  <Boundary>
    <App />
  </Boundary>,
);
