import "./app/styles/document.css";
import { startOperator } from "./app/operator/page";

const main = document.getElementById("operator");
if (!main) throw new Error("Missing #operator");
startOperator(main);
