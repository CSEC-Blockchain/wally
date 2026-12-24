import { ClosingCta } from "@/components/closing-cta";
import { Developers } from "@/components/developers";
import { Features } from "@/components/features";
import { Footer } from "@/components/footer";
import { Hero } from "@/components/hero";
import { HowItWorks } from "@/components/how-it-works";
import { Nav } from "@/components/nav";
import { Pricing } from "@/components/pricing";
import { Problem } from "@/components/problem";

export default function Home() {
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <Nav />
      <main id="main">
        <Hero />
        <Problem />
        <Features />
        <HowItWorks />
        <Developers />
        <Pricing />
        <ClosingCta />
      </main>
      <Footer />
    </>
  );
}
