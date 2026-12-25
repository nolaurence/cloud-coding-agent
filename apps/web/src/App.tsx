import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { AppLayout } from "./components/AppLayout";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { NewChatPage } from "./pages/NewChatPage";
import { ThreadPage } from "./pages/ThreadPage";
import { LoginPage } from "./pages/LoginPage";
import { useApp } from "./lib/store";
import { useTheme } from "./lib/theme";

const BotPage = lazy(() =>
  import("./pages/BotPage").then((m) => ({ default: m.BotPage })),
);
const QqThreadsPage = lazy(() =>
  import("./pages/QqThreadsPage").then((m) => ({ default: m.QqThreadsPage })),
);

const SettingsLayout = lazy(() =>
  import("./pages/settings/SettingsLayout").then((m) => ({ default: m.SettingsLayout })),
);
const GeneralSettings = lazy(() =>
  import("./pages/settings/GeneralSettings").then((m) => ({ default: m.GeneralSettings })),
);
const ProvidersSettings = lazy(() =>
  import("./pages/settings/ProvidersSettings").then((m) => ({ default: m.ProvidersSettings })),
);
const ConnectorsSettings = lazy(() =>
  import("./pages/settings/ConnectorsSettings").then((m) => ({ default: m.ConnectorsSettings })),
);
const McpSettings = lazy(() =>
  import("./pages/settings/McpSettings").then((m) => ({ default: m.McpSettings })),
);
const SkillsSettings = lazy(() =>
  import("./pages/settings/SkillsSettings").then((m) => ({ default: m.SkillsSettings })),
);
const PluginsPage = lazy(() =>
  import("./pages/PluginsPage").then((m) => ({ default: m.PluginsPage })),
);
const UsersSettings = lazy(() =>
  import("./pages/settings/UsersSettings").then((m) => ({ default: m.UsersSettings })),
);
const ArchivedThreadsSettings = lazy(() =>
  import("./pages/settings/ArchivedThreadsSettings").then((m) => ({ default: m.ArchivedThreadsSettings })),
);
const ShareThreadPage = lazy(() =>
  import("./pages/ShareThreadPage").then((m) => ({ default: m.ShareThreadPage })),
);

function RouteFallback() {
  return (
    <div className="flex h-full items-center justify-center">
      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
    </div>
  );
}

function LazyRoute({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary>
      <Suspense fallback={<RouteFallback />}>{children}</Suspense>
    </ErrorBoundary>
  );
}

export default function App() {
  useTheme();
  const user = useApp((s) => s.user);
  const authReady = useApp((s) => s.authReady);

  useEffect(() => {
    document.title = "Kloud Coding Agent";
  }, []);

  if (!authReady) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!user) {
    return (
      <ErrorBoundary>
        <Routes>
          <Route path="*" element={<LoginPage />} />
        </Routes>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <Routes>
        <Route
          path="share/:token"
          element={
            <LazyRoute>
              <ShareThreadPage />
            </LazyRoute>
          }
        />
        <Route element={<AppLayout />}>
          <Route index element={<NewChatPage />} />
          <Route
            path="bot"
            element={
              <LazyRoute>
                <BotPage />
              </LazyRoute>
            }
          />
          <Route
            path="qq"
            element={
              <LazyRoute>
                <QqThreadsPage />
              </LazyRoute>
            }
          />
          <Route
            path="qq/:threadId"
            element={
              <LazyRoute>
                <QqThreadsPage />
              </LazyRoute>
            }
          />
          <Route path="thread/:threadId" element={<ThreadPage />} />
          <Route
            path="skills"
            element={
              user.role === "admin" ? (
                <div className="h-full overflow-y-auto p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-6">
                  <div className="mx-auto max-w-2xl">
                    <LazyRoute>
                      <SkillsSettings />
                    </LazyRoute>
                  </div>
                </div>
              ) : (
                <Navigate to="/" replace />
              )
            }
          />
          <Route
            path="plugins"
            element={
              user.role === "admin" ? (
                <div className="h-full overflow-y-auto p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-6">
                  <div className="mx-auto max-w-4xl">
                    <LazyRoute>
                      <PluginsPage />
                    </LazyRoute>
                  </div>
                </div>
              ) : (
                <Navigate to="/" replace />
              )
            }
          />
          <Route
            path="settings"
            element={
              <LazyRoute>
                <SettingsLayout />
              </LazyRoute>
            }
          >
            <Route index element={<Navigate to="general" replace />} />
            <Route
              path="general"
              element={
                <LazyRoute>
                  <GeneralSettings />
                </LazyRoute>
              }
            />
            <Route
              path="archived"
              element={
                <LazyRoute>
                  <ArchivedThreadsSettings />
                </LazyRoute>
              }
            />
            <Route
              path="providers"
              element={
                user.role === "admin" ? (
                  <LazyRoute>
                    <ProvidersSettings />
                  </LazyRoute>
                ) : (
                  <Navigate to="/settings/general" replace />
                )
              }
            />
            <Route
              path="connectors"
              element={
                user.role === "admin" ? (
                  <LazyRoute>
                    <ConnectorsSettings />
                  </LazyRoute>
                ) : (
                  <Navigate to="/settings/general" replace />
                )
              }
            />
            <Route
              path="mcp"
              element={
                user.role === "admin" ? (
                  <LazyRoute>
                    <McpSettings />
                  </LazyRoute>
                ) : (
                  <Navigate to="/settings/general" replace />
                )
              }
            />
            <Route
              path="users"
              element={
                user.role === "admin" ? (
                  <LazyRoute>
                    <UsersSettings />
                  </LazyRoute>
                ) : (
                  <Navigate to="/settings/general" replace />
                )
              }
            />
            <Route path="skills" element={<Navigate to="/skills" replace />} />
            <Route path="git" element={<Navigate to="/settings/general" replace />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ErrorBoundary>
  );
}
