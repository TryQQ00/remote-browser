import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  apiRequest,
  setCsrfToken,
  type AuthResponse,
  type MeResponse,
  type StreamQuality,
  type User,
} from "./api";

type AuthStatus = "loading" | "anonymous" | "authenticated";

interface AuthContextValue {
  status: AuthStatus;
  user: User | null;
  telegramBotUsername: string | null;
  refresh: () => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  loginWithMagicToken: (token: string) => Promise<"/admin/status" | "/workspace">;
  logout: () => Promise<void>;
  clearSession: () => void;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  savePreferences: (quality: StreamQuality) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }): ReactNode {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<User | null>(null);
  const [telegramBotUsername, setTelegramBotUsername] = useState<string | null>(null);

  const clearSession = useCallback((): void => {
    setCsrfToken("");
    setUser(null);
    setStatus("anonymous");
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const data = await apiRequest<MeResponse>("/api/auth/me");
      setTelegramBotUsername(data.telegramBotUsername);
      if (!data.user || !data.csrfToken) {
        clearSession();
        return;
      }
      setCsrfToken(data.csrfToken);
      setUser(data.user);
      setStatus("authenticated");
    } catch {
      setTelegramBotUsername(null);
      clearSession();
    }
  }, [clearSession]);

  useEffect(() => {
    void refresh();
    const onUnauthorized = (): void => clearSession();
    const onRefresh = (): void => void refresh();
    window.addEventListener("rb:unauthorized", onUnauthorized);
    window.addEventListener("rb:refresh-auth", onRefresh);
    return () => {
      window.removeEventListener("rb:unauthorized", onUnauthorized);
      window.removeEventListener("rb:refresh-auth", onRefresh);
    };
  }, [clearSession, refresh]);

  const login = useCallback(async (username: string, password: string): Promise<void> => {
    const data = await apiRequest<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: { username, password },
    });
    setCsrfToken(data.csrfToken);
    setUser(data.user);
    setStatus("authenticated");
  }, []);

  const loginWithMagicToken = useCallback(async (token: string): Promise<"/admin/status" | "/workspace"> => {
    const data = await apiRequest<AuthResponse>("/api/auth/magic-link/consume", {
      method: "POST",
      body: { token },
    });
    setCsrfToken(data.csrfToken);
    setUser(data.user);
    setStatus("authenticated");
    return data.openAdminStatus ? "/admin/status" : "/workspace";
  }, []);

  const logout = useCallback(async (): Promise<void> => {
    try {
      await apiRequest<void>("/api/auth/logout", { method: "POST" });
    } catch {
      // The local session is cleared even if the server session already expired.
    } finally {
      clearSession();
    }
  }, [clearSession]);

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string): Promise<void> => {
      await apiRequest<void>("/api/auth/change-password", {
        method: "POST",
        body: { currentPassword, newPassword },
      });
      await refresh();
    },
    [refresh],
  );

  const savePreferences = useCallback(async (quality: StreamQuality): Promise<void> => {
    await apiRequest<{ preferences: { quality: StreamQuality } }>("/api/workspace/preferences", {
      method: "PUT",
      body: { quality },
    });
    setUser((current) => (current ? { ...current, preferences: { quality } } : current));
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      telegramBotUsername,
      refresh,
      login,
      loginWithMagicToken,
      logout,
      clearSession,
      changePassword,
      savePreferences,
    }),
    [
      status,
      user,
      telegramBotUsername,
      refresh,
      login,
      loginWithMagicToken,
      logout,
      clearSession,
      changePassword,
      savePreferences,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
