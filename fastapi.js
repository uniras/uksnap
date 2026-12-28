// uksnap/fastapi: run Python written in HTML on a real FastAPI inside the browser
// MIT License
import { serve } from "./serve.js";

/** serve({ runtime: "python" }) under its original name. Flask works too */
export const fastapi = (options) => serve({ runtime: "python", ...options });
