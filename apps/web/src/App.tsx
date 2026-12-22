import type { ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./AuthContext";
import { PageLoading } from "./components/PageLoading";
import { AdminStatusPage } from "./pages/AdminStatusPage";
import { AdminUsersPage } from "./pages/AdminUsersPage";
import { ChangePasswordPage } from "./pages/ChangePasswordPage";
import { LoginPage } from "./pages/LoginPage";
import { MagicLoginPage } from "./pages/MagicLoginPage";
import { PrepareWorkspacePage } from "./pages/PrepareWorkspacePage";
import { WorkspacePage } from "./pages/WorkspacePage";

function RequireUser({
  children,
  allowPasswordChange = false,
}: {
  children: ReactNode;
  allowPasswordChange?: boolean;
}) {
  const auth = useAuth();
  if (auth.status === "loading") return <PageLoading />;
  if (!auth.user) return <Navigate to="/login" replace />;
  if (auth.user.mustChangePassword && !allowPasswordChange) {
    return <Navigate to="/change-password" replace />;
  }
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const auth = useAuth();
  if (auth.status === "loading") return <PageLoading />;
  if (!auth.user) return <Navigate to="/login" replace />;
  if (auth.user.mustChangePassword) return <Navigate to="/change-password" replace />;
  if (auth.user.role !== "admin") return <Navigate to="/workspace" replace />;
  return <>{children}</>;
}

function HomeRedirect() {
  const auth = useAuth();
  if (auth.status === "loading") return <PageLoading />;
  if (!auth.user) return <Navigate to="/login" replace />;
  return (
    <Navigate
      to={auth.user.mustChangePassword ? "/change-password" : "/workspace"}
      replace
    />
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/magic" element={<MagicLoginPage />} />
        <Route
          path="/change-password"
          element={
            <RequireUser allowPasswordChange>
              <ChangePasswordPage />
            </RequireUser>
          }
        />
        <Route
          path="/workspace"
          element={
            <RequireUser>
              <WorkspacePage />
            </RequireUser>
          }
        />
        <Route
          path="/admin/users"
          element={
            <RequireAdmin>
              <AdminUsersPage />
            </RequireAdmin>
          }
        />
        <Route
          path="/admin/status"
          element={
            <RequireAdmin>
              <AdminStatusPage />
            </RequireAdmin>
          }
        />
        <Route
          path="/admin/prepare/:slotId"
          element={
            <RequireAdmin>
              <PrepareWorkspacePage />
            </RequireAdmin>
          }
        />
        <Route path="/" element={<HomeRedirect />} />
        <Route path="*" element={<HomeRedirect />} />
      </Routes>
    </BrowserRouter>
  );
}
