import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { checkAuthStatus, installAuthFetchInterceptor } from "./lib/auth";
import { initWorkspace } from "./lib/store";
import "./index.css";

installAuthFetchInterceptor();

void checkAuthStatus().then(async (authenticated) => {
  if (authenticated) {
    await initWorkspace();
  }
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "") || "/"}>
        <App />
      </BrowserRouter>
    </React.StrictMode>,
  );
});
