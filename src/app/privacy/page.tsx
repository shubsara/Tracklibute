import type { Metadata } from "next";

import { LEGAL } from "../_legal/details";
import { LegalPage, Mail } from "../_legal/prose";

export const metadata: Metadata = { title: "Privacy Policy · Tracklibute" };

const GOOGLE_POLICY = "https://developers.google.com/terms/api-services-user-data-policy";

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy">
      <p>
        Tracklibute is run by {LEGAL.company}, {LEGAL.registeredAddress} (&ldquo;we&rdquo;, &ldquo;us&rdquo;). This policy explains what data Tracklibute collects, why, who it is shared with, how long it is kept, and your rights.
      </p>

      <h2>1. What we collect</h2>
      <ul>
        <li>
          <strong>Account details:</strong> your name, email address and Google account identifier when you sign in with Google.
        </li>
        <li>
          <strong>Gmail data (only if you connect Gmail):</strong> for emails from the last 90 days and new emails after that, we read the sender, recipients (to, cc, bcc), subject, a short preview, the plain-text body (up to 50,000 characters per email), dates, Gmail labels and threading headers. We skip drafts, spam, trash and chats. We do not read or store attachments.
        </li>
        <li>
          <strong>Follow-up drafts (only if you use Draft follow-up):</strong> when you ask for a draft, we use the reason the deal or lead was flagged, its CRM details and up to three recent emails from your own mailbox to write it. If you save it, we create it in your Gmail drafts. We do not store the text of drafts; we keep a record that a draft was saved, who it was addressed to and when.
        </li>
        <li>
          <strong>CRM data (only if your team connects a CRM):</strong> contacts, companies, deals, deal stages, owners and related dates from HubSpot, Pipedrive or Zoho, read-only.
        </li>
        <li>
          <strong>Usage records:</strong> a log of account events such as sign-in, connecting or disconnecting an app, and sync results. These do not contain email content.
        </li>
        <li>
          <strong>Session cookie:</strong> one secure cookie that keeps you signed in.
        </li>
      </ul>
      <p>We do not use advertising or analytics trackers.</p>

      <h2>2. How we use it</h2>
      <p>
        We use your data only to provide Tracklibute&rsquo;s features: matching emails to CRM deals, showing which deals and leads need follow-up, showing your daily follow-up list, and writing follow-up drafts when you ask for one. We also use it to keep the service secure and fix problems.
      </p>
      <p>We do not sell your data, use it for advertising, or use it to train AI models.</p>

      <h2>3. Google user data and Limited Use</h2>
      <p>
        Tracklibute&rsquo;s use and transfer of information received from Google APIs to any other app will adhere to the <a href={GOOGLE_POLICY}>Google API Services User Data Policy</a>, including the Limited Use requirements. In particular:
      </p>
      <ul>
        <li>Gmail access is read-only unless you use Draft follow-up. Then, with your permission, Tracklibute can save a draft you have reviewed into your Gmail drafts. Google&rsquo;s permission for drafts also covers sending, but Tracklibute only creates drafts: it never sends, deletes or changes your emails.</li>
        <li>We use Gmail data only to provide the features you can see in the app.</li>
        <li>We do not transfer Gmail data to others except to provide those features, for security, to comply with law, or as part of a merger or sale with notice to you.</li>
        <li>We do not use Gmail data for advertising, and we do not use it to create, train or improve general AI or machine-learning models.</li>
        <li>Our staff do not read your emails unless you ask us to for support, it is needed for security or to comply with law, or the data is aggregated and anonymised.</li>
      </ul>

      <h2>4. Who in your team can see what</h2>
      <p>
        Your synced emails are visible only to you. Your team can see that a deal or contact had email activity (for example, the date of the last email) but not the email content. CRM data is visible to members of your team&rsquo;s workspace.
      </p>

      <h2>5. Service providers</h2>
      <p>We use these providers to run Tracklibute. Each processes data only on our instructions.</p>
      <ul>
        <li>
          <strong>Vercel:</strong> app hosting; all app data in transit and short-lived request logs.
        </li>
        <li>
          <strong>{LEGAL.database}:</strong> database; all stored data.
        </li>
        <li>
          <strong>Google:</strong> sign-in and Gmail access; account and Gmail data.
        </li>
        <li>
          <strong>HubSpot, Pipedrive or Zoho:</strong> the CRM connection your team chooses; CRM data.
        </li>
        <li>
          <strong>Anthropic:</strong> AI drafting for the Draft follow-up feature, only once that feature is turned on for your team; the email thread and deal details needed to write one draft.
        </li>
      </ul>
      <p>
        When the Draft follow-up feature is turned on, we send Anthropic only what is needed to write the draft. Under Anthropic&rsquo;s commercial terms, this data is not used to train their models. We will update this policy and tell you before we add another AI provider.
      </p>

      <h2>6. Security</h2>
      <p>
        We encrypt connection tokens for Gmail and CRMs at rest, use encrypted connections (HTTPS), keep each user&rsquo;s emails separated at the database level, and use secure, HTTP-only cookies. No system is perfectly secure; if a breach affects your data, we will tell you and the authorities as the law requires.
      </p>

      <h2>7. How long we keep data</h2>
      <ul>
        <li>
          <strong>Emails:</strong> we delete the text of each email 30 days after it was received. After that we keep only its sender, recipients, subject, dates, labels and a short preview, so your follow-up history still works. If an email is deleted in Gmail, we delete our copy on the next sync. If you disconnect Gmail, we stop syncing and revoke our access at Google; email text is still deleted at 30 days, and the rest stays until you ask us to delete it or close your account.
        </li>
        <li>
          <strong>CRM data:</strong> deleted as soon as your team disconnects the CRM.
        </li>
        <li>
          <strong>Account details and usage records:</strong> kept while your account is open.
        </li>
        <li>
          <strong>After you close your account:</strong> we delete your data within 30 days, except where the law requires us to keep it.
        </li>
        <li>
          <strong>Hosting logs:</strong> kept by our hosting provider for a short period under its own policy.
        </li>
      </ul>

      <h2>8. Your rights</h2>
      <p>Under India&rsquo;s Digital Personal Data Protection Act, 2023, and similar laws, you can ask to:</p>
      <ul>
        <li>see what personal data we hold about you;</li>
        <li>correct or update it;</li>
        <li>delete it;</li>
        <li>withdraw consent (for example, by disconnecting Gmail);</li>
        <li>name someone to act for you if you die or cannot act.</li>
      </ul>
      <p>
        Email <Mail to={LEGAL.supportEmail} />. We answer within 30 days.
      </p>

      <h2>9. Your team&rsquo;s contacts</h2>
      <p>
        When your company uses Tracklibute, it decides what data is processed about its contacts and customers. We process that data on your company&rsquo;s behalf. Requests from those people about their data should go to your company, and we will help your company answer them.
      </p>

      <h2>10. Grievance officer</h2>
      <p>
        Name: {LEGAL.grievanceOfficer.name}
        <br />
        Email: <Mail to={LEGAL.grievanceOfficer.email} />
      </p>
      <p>We acknowledge complaints within 7 days and aim to resolve them within 30 days. If you are not satisfied, you may complain to the Data Protection Board of India.</p>

      <h2>11. Where data is stored</h2>
      <p>Your data may be stored and processed outside India, including in the United States, by the providers listed above.</p>

      <h2>12. Children</h2>
      <p>Tracklibute is a business tool and is not meant for anyone under 18.</p>

      <h2>13. Changes</h2>
      <p>We will post changes on this page and update the effective date. For important changes, we will tell you by email or in the app before they take effect.</p>

      <h2>14. Contact</h2>
      <p>
        {LEGAL.company}, {LEGAL.registeredAddress}. Email: <Mail to={LEGAL.supportEmail} />.
      </p>
    </LegalPage>
  );
}
