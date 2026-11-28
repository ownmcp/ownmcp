import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";

const scheme = window.matchMedia("(prefers-color-scheme: dark)");
const follow = () => document.documentElement.classList.toggle("dark", scheme.matches);
follow();
scheme.addEventListener("change", follow);

const target = document.getElementById("app");
if (target !== null) mount(App, { target });
