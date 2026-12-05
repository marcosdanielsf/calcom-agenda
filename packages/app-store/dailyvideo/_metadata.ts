import process from "node:process";
import type { AppMeta } from "@calcom/types/App";

export const metadata = {
  name: "Videochamada",
  description:
    "Videochamada no navegador, sem instalar nada: o link vai na confirmação da reserva.",
  installed: !!process.env.DAILY_API_KEY,
  type: "daily_video",
  variant: "conferencing",
  url: "https://daily.co",
  categories: ["conferencing"],
  logo: "icon.svg",
  publisher: "Socialfy Agenda",
  category: "conferencing",
  slug: "daily-video",
  title: "Videochamada",
  isGlobal: true,
  email: "help@cal.com",
  appData: {
    location: {
      linkType: "dynamic",
      type: "integrations:daily",
      label: "Videochamada",
    },
  },
  key: { apikey: process.env.DAILY_API_KEY },
  dirName: "dailyvideo",
  isOAuth: false,
} as AppMeta;

export default metadata;
