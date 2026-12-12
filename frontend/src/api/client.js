import axios from "axios";
import { auth } from "../firebase/config";

const configuredApiBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim();
const isStagingBuild = import.meta.env.VITE_DEPLOYMENT_ENV === "staging";

if (isStagingBuild && !configuredApiBaseUrl) {
  throw new Error(
    "VITE_API_BASE_URL must be configured for staging builds."
  );
}

// Preserve the existing production fallback. Staging builds opt into the
// explicit check above by setting VITE_DEPLOYMENT_ENV=staging.
const API_BASE_URL = configuredApiBaseUrl || "https://smartpal.onrender.com";

const apiClient = axios.create({
  baseURL: API_BASE_URL,
});

apiClient.interceptors.request.use(async (config) => {
  const user = auth.currentUser;

  if (user) {
    const token = await user.getIdToken();

    config.headers = config.headers || {};
    config.headers.Authorization = `Bearer ${token}`;
  }

  return config;
});

export default apiClient;
