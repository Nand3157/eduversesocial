type GeminiUser = {
  user_metadata?: Record<string, unknown> | null;
};

export const GEMINI_ADULT_ATTESTATION_KEY = "eduverse_gemini_adult_confirmed";

export function isGeminiAdultConfirmed(user: GeminiUser | null | undefined): boolean {
  return user?.user_metadata?.[GEMINI_ADULT_ATTESTATION_KEY] === true;
}

export function isGeminiPaidServiceConfirmed(): boolean {
  return process.env.GEMINI_PAID_SERVICE_CONFIRMED === "true";
}

export function geminiAccessBlock(user: GeminiUser | null | undefined) {
  if (!isGeminiAdultConfirmed(user)) {
    return {
      status: 403 as const,
      errorCode: "GEMINI_ADULT_CONFIRMATION_REQUIRED",
      message: "Confirm that you are 18 or older before using EduVerse AI features."
    };
  }

  if (!isGeminiPaidServiceConfirmed()) {
    return {
      status: 503 as const,
      errorCode: "GEMINI_PAID_SERVICE_REQUIRED",
      message: "EduVerse AI is temporarily unavailable until a paid Gemini API service is confirmed."
    };
  }

  return null;
}
