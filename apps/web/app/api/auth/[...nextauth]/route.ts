import { handlers } from "@/auth";
import { wrapAuthHandler } from "@/authRecovery";

export const GET = wrapAuthHandler(handlers.GET);
export const POST = wrapAuthHandler(handlers.POST);
