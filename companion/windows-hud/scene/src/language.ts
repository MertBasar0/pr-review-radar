import labels from "./labels.json";

export type Language = "tr" | "en";
const key = "odak.language";
const saved = localStorage.getItem(key);
export const initialLanguage: Language = saved === "tr" || saved === "en" ? saved :
  navigator.language.toLowerCase().startsWith("tr") ? "tr" : "en";
let current = initialLanguage;
export function setLanguage(lang: Language) {
  current = lang;
  document.documentElement.lang = lang;
  document.title = "PR Radar · " + (lang === "tr" ? "Odak Sahnesi" : "Focus Stage");
  localStorage.setItem(key, lang);
}

// Only HUD-owned labels. Never rewrite user messages, Markdown or publication drafts.
export function ui(value: string): string {
  if (current === "tr") return value;
  if (Object.hasOwn(labels, value)) return labels[value as keyof typeof labels];
  return value.replace(/Yerel · /g, "Local · ").replace(/ CI HATA$/, " CI FAILURES")
    .replace(/^Ortak PR /, "Shared PR ")
    .replace("Mevcut dalda yerel oturum başlat", "Start a local session on this branch")
    .replace("Robo erişimi kapalı (önceki kayıt Paused korunur)", "Robo unavailable · previous session preserved")
    .replace("main çakışması", "conflict with main")
    .replace("Salt-okunur inceleyici akışı", "Read-only review")
    .replace("PR farkını aç", "View PR diff")
    .replace("İçin İnceleme Yanıtı veya LGTM Taslağı Hazırla", "· Draft a review or LGTM")
    .replace(/^Bu PR size ait değil (.+?);.*/, "Review $1 without pushing to the author’s branch.")
    .replace(/^(.+?) PR'ı inceleme takibinde.*/, "Reviewing a PR by $1. Only comments are allowed.")
    .replace(/^Başarısız kontrol: /, "Failed check · ")
    .replace(/^Test hatası değil: (\d+) fork iş akışı.*/, "$1 fork workflows need approval.")
    .replace(/ oturumu sonraki yönlendirmeni bekliyor\.$/, " is waiting for instructions.")
    .replace(/ GitHub yayın taslağı senin onayını bekliyor\.$/, " drafts ready for approval.")
    .replace("Kontroller ve yorumlar", "Checks and comments")
    .replace("fork workflow onay bekliyor", "fork workflows need approval")
    .replace("iş akışı onay bekliyor", "workflows need approval");
}
