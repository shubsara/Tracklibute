import type { Metadata } from "next";
import Link from "next/link";

import { LEGAL } from "../_legal/details";
import { LegalPage, Mail } from "../_legal/prose";

export const metadata: Metadata = { title: "Terms of Service · Tracklibute" };

export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service">
      <p>
        These terms are an agreement between you (and the company you sign up for) and {LEGAL.company}, {LEGAL.registeredAddress}. By using Tracklibute, you agree to them.
      </p>

      <h2>1. The service</h2>
      <p>Tracklibute connects to your team&rsquo;s CRM and your Gmail, read-only, to show which deals and leads need follow-up. If you use Draft follow-up and allow it, Tracklibute can also save drafts in your Gmail for you to review and send yourself. It never sends, deletes or changes emails, and it does not write to your CRM.</p>

      <h2>2. Early access</h2>
      <p>Tracklibute is in early access. Features may change, and the service may have errors or downtime. We will tell you about major changes.</p>

      <h2>3. Your account</h2>
      <p>
        You must be 18 or older and authorised to connect your company&rsquo;s accounts. Keep your sign-in secure and tell us about any unauthorised use. Your company&rsquo;s workspace admin manages who can join and which CRM is connected.
      </p>

      <h2>4. Your data</h2>
      <p>
        You and your company own your data. You give us permission to process it only to provide the service, as described in our <Link href="/privacy">Privacy Policy</Link>. You confirm you have the right to connect the accounts and data you connect, including data about your contacts.
      </p>

      <h2>5. Acceptable use</h2>
      <p>Do not use Tracklibute to break the law, send spam, access data you are not allowed to access, attack or overload the service, or copy or resell it.</p>

      <h2>6. Fees</h2>
      <p>Early access may be free or paid as agreed with you in writing. Paid plans are billed in advance, plus GST where it applies. We will give at least 30 days&rsquo; notice before changing prices.</p>

      <h2>7. Third-party services</h2>
      <p>
        Tracklibute relies on Google, your CRM provider and the providers listed in our Privacy Policy. Their terms apply to your use of their services, and we are not responsible for their outages or changes.
      </p>

      <h2>8. AI features</h2>
      <p>
        If your team turns on the Draft follow-up feature, Tracklibute uses Anthropic to write draft emails. Drafts are suggestions; you review and send them yourself. Check each draft before you use it, because AI can make mistakes.
      </p>

      <h2>9. Our intellectual property</h2>
      <p>We own Tracklibute&rsquo;s software, design and brand. You may use the service under these terms but may not copy, change or reverse engineer it. If you send us feedback, we may use it freely.</p>

      <h2>10. Confidentiality</h2>
      <p>Each side will keep the other&rsquo;s non-public information confidential and use it only for this agreement.</p>

      <h2>11. Disclaimer</h2>
      <p>The service is provided &ldquo;as is&rdquo;. We do not promise it will be error-free or that its suggestions will win deals.</p>

      <h2>12. Limit of liability</h2>
      <p>
        To the extent the law allows, neither side is liable for indirect or lost-profit damages. Our total liability is limited to the fees you paid us in the 12 months before the claim. This limit does not apply to breaches of confidentiality or to amounts the law does not let us limit.
      </p>

      <h2>13. Ending the agreement</h2>
      <p>
        You can stop using Tracklibute and close your account at any time. We may suspend or close accounts that break these terms. After closure, we delete your data within 30 days, as described in our Privacy Policy.
      </p>

      <h2>14. Changes</h2>
      <p>We may update these terms. We will give at least 15 days&rsquo; notice of important changes by email or in the app.</p>

      <h2>15. Governing law</h2>
      <p>These terms are governed by the laws of India. Courts in {LEGAL.courtCity} have jurisdiction.</p>

      <h2>16. Contact</h2>
      <p>
        {LEGAL.company}, {LEGAL.registeredAddress}. Email: <Mail to={LEGAL.supportEmail} />.
      </p>
    </LegalPage>
  );
}
