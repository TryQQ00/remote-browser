import { Link, NavLink, useNavigate } from "react-router-dom";
import { useAuth } from "../AuthContext";

export function AppHeader() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  if (!user) return null;

  const handleLogout = async (): Promise<void> => {
    await logout();
    navigate("/login", { replace: true });
  };

  return (
    <header className="app-header">
      <div className="app-header-inner">
        <div className="header-left">
          <Link to="/workspace" className="brand">
            Удалённый браузер
          </Link>
          {user.role === "admin" ? (
            <nav className="header-nav" aria-label="Разделы администратора">
              <NavLink to="/admin/users">Пользователи</NavLink>
              <NavLink to="/admin/status">Состояние</NavLink>
            </nav>
          ) : null}
        </div>
        <div className="header-right">
          <span className="header-user" title={user.username}>
            {user.displayName}
          </span>
          <button type="button" className="text-button" onClick={() => void handleLogout()}>
            Выйти
          </button>
        </div>
      </div>
    </header>
  );
}
