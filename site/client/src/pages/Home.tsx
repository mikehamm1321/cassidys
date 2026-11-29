import { Link } from "wouter";
import { Stamp } from "@/components/redesign/Stamp";
import { ArrowUpRightIcon, PhoneIcon, SliceIcon } from "@/components/redesign/Icons";
import { ORDER_URL } from "@/lib/ordering";
import { HomeCarousel, type HomeCarouselSlide } from "@/components/redesign/HomeCarousel";
import heroImage from "@assets/CP2_1769180801705.jpg";
import diningImage from "@assets/IMG_8097_1752615742666.jpeg";
import modeloImage from "@assets/85255006_128853958648066_3077709706739843072_n.jpg";
import arcadeImage from "@assets/IMG_6764.jpg";
import merchHoodie from "@assets/IMG_0305_1754095638808.jpeg";
import merchShirt from "@assets/IMG_0308_1754095638810.jpeg";
import merchHat from "@assets/IMG_0311_1754095638810.jpeg";

const phone = "tel:+18317242271";
const commitmentSlides: HomeCarouselSlide[] = [
  { image: "/images/fresh-ingredients.jpg", alt: "Fresh Ingredients", title: "Fresh Ingredients", width: 1120, height: 1400 },
  { image: "/images/local-produce.jpg", alt: "Local Favorite", title: "Local Favorite", width: 1400, height: 933 },
  { image: diningImage, alt: "Spacious Dining", title: "Spacious Dining", width: 1170, height: 921 },
];
const beerSlides: HomeCarouselSlide[] = [
  { image: "/images/beer-taps.jpg", alt: "Premium Beer Taps at Cassidy's Pizza", width: 1050, height: 1400 },
  { image: modeloImage, alt: "Pepperoni Pizza with Modelo Beer", width: 1440, height: 995 },
];
const merchSlides: HomeCarouselSlide[] = [
  { image: merchHoodie, alt: "", label: "Cassidy's Pizza hoodie", width: 1611, height: 1565, href: "https://fb1bgw-0t.myshopify.com" },
  { image: merchShirt, alt: "", label: "Cassidy's Pizza tee", width: 2017, height: 1407, href: "https://fb1bgw-0t.myshopify.com", imageStyle: { objectPosition: "38% center" } },
  { image: merchHat, alt: "", label: "Cassidy's Pizza hat", width: 1399, height: 1502, href: "https://fb1bgw-0t.myshopify.com" },
];

export default function Home() {
  return (
    <>
      <section className="cp-hero">
        <div className="cp-wrap cp-hero__grid">
          <div>
            <h1><span className="cp-hero__welcome">Welcome to</span>{" "}<span className="cp-hero__name">Cassidy's Pizza</span></h1>
            <p className="cp-hero__tagline">Serving the best pizza in Watsonville since 1975</p>
            <p className="cp-hero__lead">Experience Watsonville's top-rated family-owned pizzeria serving hand made, fresh-topping pizza since 1975.</p>
            <div className="cp-hero__actions">
              <Link className="cp-btn cp-btn--sauce" href="/menu"><SliceIcon />View Our Menu</Link>
              <a className="cp-btn cp-btn--outline" href={phone}><PhoneIcon />Order Now</a>
              {ORDER_URL && <a className="cp-btn cp-btn--mustard" href={ORDER_URL}><SliceIcon />Order Online</a>}
            </div>
          </div>
          <div className="cp-hero__media">
            <img className="cp-hero__photo" src={heroImage} alt="Cassidy's Pizza Watsonville CA — fresh pepperoni pizza with vegetables" width="1080" height="1350" {...{ fetchpriority: "high" }} />
            <Stamp className="cp-hero__stamp" />
          </div>
        </div>
      </section>

      <section className="cp-section cp-section--tint" aria-labelledby="commitment-title">
        <div className="cp-wrap">
          <div className="cp-intro">
            <h2 className="cp-h2" id="commitment-title">Our Commitment</h2>
            <p className="cp-statement">Every Pizza tells a story of hard work, quality, and local pride.</p>
          </div>
          <HomeCarousel className="cp-home-carousel--commitment" label="Our Commitment photos" slides={commitmentSlides} />
        </div>
      </section>

      <section className="cp-section cp-night" aria-labelledby="beer-title">
        <div className="cp-wrap cp-parlor__grid">
          <div className="cp-feature">
            <HomeCarousel className="cp-home-carousel--beer" label="Beer and pizza photos" slides={beerSlides} />
            <div className="cp-feature__body">
              <h3 className="cp-h3" id="beer-title">Premium beer selection</h3>
            </div>
          </div>
          <div className="cp-arcade">
            <img src={arcadeImage} alt="Cassidy's Pizza Arcade Room - Classic Games" width="1060" height="786" loading="lazy" decoding="async" style={{ objectPosition: "42% center" }} />
            <p>Enjoy classic arcade games while waiting for your pizza.</p>
          </div>
        </div>
      </section>

      <section className="cp-section" aria-label="Merch">
        <div className="cp-wrap">
          <div className="cp-merch">
            <span className="cp-merch__head">
              <a className="cp-merch__title-link" href="https://fb1bgw-0t.myshopify.com" target="_blank" rel="noopener noreferrer"><span className="cp-merch__title">Shop Merch</span></a>
              <span className="cp-merch__arrow" aria-hidden="true"><ArrowUpRightIcon /></span>
            </span>
            <HomeCarousel className="cp-home-carousel--merch" label="Cassidy's Pizza merchandise" slides={merchSlides} />
          </div>
        </div>
      </section>
    </>
  );
}