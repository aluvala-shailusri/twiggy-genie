/** "New conversation" is in the sidebar on every page; the Genie page starts it when it is, or becomes, the open page. */
export const NEW_CHAT_KEY = "twiggy-genie-new";
export const NEW_CHAT_EVENT = "twiggy:new-chat";

export function requestNewChat() {
  try {
    sessionStorage.setItem(NEW_CHAT_KEY, "1");
  } catch {
    /* Without storage the page simply opens as it was. */
  }
  window.dispatchEvent(new Event(NEW_CHAT_EVENT));
}
