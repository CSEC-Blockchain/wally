import type { Metadata } from "next";
import { EmailForm } from "@/components/email-form";
import { Footer } from "@/components/footer";
import { Nav } from "@/components/nav";
import styles from "./privacy.module.css";

export const metadata: Metadata = {
  title: "Privacy | Wally",
  description: "What Wally stores when you ask for early access, and how to have it removed.",
};

export default function Privacy() {
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <Nav />
      <main id="main" className={`wrap ${styles.page}`}>
        <h1>Privacy</h1>
        <p>This page covers the early access list, the only place this site asks for personal details.</p>

        <h2>What we store</h2>
        <p>Your email address, your answer about what your agent will pay for if you give one, and the time you signed up.</p>

        <h2>What it’s for</h2>
        <p>We use your email to contact you about early access to Wally, and your answer to decide what to build. We don’t sell the list or publish it.</p>

        <h2>Where it’s kept</h2>
        <p>In a private database hosted by Neon in the United States. Only the Wally team can read it. The website itself can add a signup but can’t read the list back.</p>
        <p>Vercel hosts this site and processes technical details of each visit, such as IP addresses, to run it. The site has no analytics or advertising trackers.</p>

        <h2 id="removal">Remove your details</h2>
        <p>We keep your signup until you ask us to remove it. Enter the address you signed up with, and a person will delete it along with this request.</p>
        <EmailForm kind="removal" />
      </main>
      <Footer />
    </>
  );
}
