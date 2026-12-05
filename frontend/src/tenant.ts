import "./app/styles/document.css";
import { startTenant } from "./app/tenant/page";

const main = document.getElementById("tenant");
if (!main) throw new Error("Missing #tenant");
startTenant(main);
