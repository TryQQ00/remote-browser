import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthProvider } from "./AuthContext";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");

createRoot(root).render(
  <AuthProvider>
    <App />
  </AuthProvider>,
);
