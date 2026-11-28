import { SITE } from "@/lib/agentic/site";
import { SITE_URL } from "@/lib/site";

/**
 * Canonical answers to the questions AI engines and human visitors ask most.
 * Every surface — landing FAQ section, FAQPage JSON-LD, llms.txt and the
 * markdown edition — renders from this single array so answers never drift.
 * Facts are grounded in actual product behavior: free during early access,
 * no credit card, Meta tokens revocable anytime, self-serve account deletion.
 */
export const FAQS: ReadonlyArray<{ question: string; answer: string }> = [
  {
    question: "What is EduVerse?",
    answer:
      "EduVerse is a social intelligence platform for Instagram Reels, Facebook Pages, and Threads. It connects through the official Meta Graph API, keeps your real engagement signals in a persistent audience memory (reach, saves, comment sentiment, posting windows), and recommends what to post and when."
  },
  {
    question: "How much does EduVerse cost?",
    answer:
      "EduVerse is free during early access. Sign up at /signup with no credit card — every current feature (Meta connection, live analytics, audience memory, AI recommendations, publishing) is included at $0. A paid Pro tier with higher limits is planned, but nothing is billed today and no payment method is ever requested."
  },
  {
    question: "What are the cancellation and refund terms?",
    answer:
      "Because EduVerse is free during early access, there is nothing to cancel and nothing to refund. No card is stored and nothing renews. You can disconnect an account from Dashboard > Settings, revoke EduVerse's authorization in Meta's Business settings, or request account deletion from Settings. If server deletion is unavailable, contact privacy@eduverse.app for help."
  },
  {
    question: "What kind of customer support is offered?",
    answer:
      `Contact ${SITE.email} for product help or privacy@eduverse.app for privacy and deletion requests. Do not email passwords or access tokens. The Privacy & Data Security page explains the available data export and deletion options.`
  },
  {
    question: "How does EduVerse work?",
    answer:
      "Three steps: (1) Create a free account or preview the read-only sandbox demo first — no login needed. (2) Connect Facebook Pages with linked Instagram accounts, Instagram Business or Creator accounts directly, or Threads through Meta's official OAuth consent screen; tokens are exchanged server-side, AES-256-GCM encrypted, and scoped to your workspace. (3) EduVerse indexes the returned posts and engagement callbacks into audience memory and surfaces recommendations, charts, and a publishing scheduler grounded in that live data."
  },
  {
    question: "Who is EduVerse for?",
    answer:
      "Creators and small social teams who post regularly on Instagram Reels, Facebook Pages, or Threads and want decisions driven by their real audience behavior instead of generic best practices — especially anyone tired of guessing what to publish next."
  },
  {
    question: "What makes EduVerse different from other social tools?",
    answer:
      "Persistent audience memory: instead of resetting after each session like typical dashboards, EduVerse compounds what it learns from your engagement callbacks, so recommendations sharpen as your audience changes. It also labels sandbox data as simulated, and it only shows numbers Meta actually returned."
  },
  {
    question: "Is my Meta data safe with EduVerse?",
    answer:
      "Access uses Meta's official consent flow with the permissions needed for the selected integration. Stored tokens are AES-256-GCM encrypted and isolated per workspace by row-level security. Disconnecting removes the stored token from EduVerse; revoke the authorization grant in Meta Business settings as well. Full details are on the Privacy & Data Security page."
  }
];

/** schema.org FAQPage node for JSON-LD injection, derived from FAQS. */
export function faqPageJsonLd(baseUrl = SITE_URL) {
  return {
    "@type": "FAQPage",
    "@id": `${baseUrl}/#faq`,
    mainEntity: FAQS.map((faq) => ({
      "@type": "Question",
      name: faq.question,
      acceptedAnswer: { "@type": "Answer", text: faq.answer }
    }))
  };
}
