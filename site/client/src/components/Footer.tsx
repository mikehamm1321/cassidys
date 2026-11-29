import { Link } from "wouter";
import { Facebook, Instagram, Star } from "lucide-react";
import footerLogoPath from "@assets/Cassidys_logo_rgb_02.png";

export default function Footer() {
  const quickLinks = [
    { href: "/", label: "Home" },
    { href: "/menu", label: "Menu" },
    { href: "/about", label: "About Us" },
    { href: "#contact", label: "Contact" },
  ];

  return (
    <footer id="contact" className="bg-charcoal vintage-texture py-12">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="grid md:grid-cols-6 gap-8">
          {/* Logo & Description */}
          <div className="md:col-span-3">
            <div className="flex items-start space-x-3 mb-4">
              <img 
                src={footerLogoPath} 
                alt="Cassidy's Pizza Logo" 
                className="w-40 h-40 object-contain mt-1"
              />
              <div>
                <h3 className="font-playfair text-2xl font-bold text-white">Cassidy's Pizza</h3>
                <p className="font-dancing text-white">Best Pizza in Town</p>
                <div className="text-white text-lg mt-2">
                  <a href="tel:+18317242271" className="hover:text-warm-gold transition-colors">
                    (831) 724-2271
                  </a>
                  <br />
                  <a 
                    href="https://g.co/kgs/v9bqfdJ" 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="hover:text-warm-gold transition-colors"
                  >
                    1400 Freedom Blvd.<br />
                    Watsonville, CA
                  </a>
                  <br />
                  <span className="text-lg">
                    Sun-Thurs 11am-10pm<br />
                    Fri-Sat 11am-11pm
                  </span>
                </div>
              </div>
            </div>
            <p className="text-cream-white/80 leading-relaxed max-w-md mb-6">
              Serving authentic Italian cuisine with passion and tradition since 1975. Every pizza tells a story of family, heritage, and love for the craft.
            </p>

            {/* Social Media Section */}
            <div className="mb-2">
              <p className="text-white text-sm font-medium mb-2">
                Get social! Follow us on here
              </p>
              <div className="flex mt-1 mb-2">
                <svg className="w-4 h-4 text-warm-gold animate-bounce ml-8" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd" />
                </svg>
              </div>
            </div>

            <div className="flex space-x-4">
              <a
                href="https://www.facebook.com/cassidyspizzaofficial/"
                target="_blank"
                rel="noopener noreferrer"
                className="w-10 h-10 bg-burgundy rounded-full flex items-center justify-center text-cream-white hover:bg-burgundy/80 transition-colors duration-300"
              >
                <Facebook className="h-5 w-5" />
              </a>
              <a
                href="https://www.instagram.com/cassidyspizza/?hl=en"
                target="_blank"
                rel="noopener noreferrer"
                className="w-10 h-10 bg-burgundy rounded-full flex items-center justify-center text-cream-white hover:bg-burgundy/80 transition-colors duration-300"
              >
                <Instagram className="h-5 w-5" />
              </a>

            </div>
          </div>

          {/* Google Maps */}
          <div className="md:col-span-2">
            <h4 className="font-playfair text-xl font-bold text-cream-white mb-4">Find Us</h4>
            <div className="rounded-lg overflow-hidden gold-border">
              <iframe
                src="https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3044.1234567890123!2d-121.7659!3d36.9134!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x808e40c2c2c2c2c2%3A0x1234567890abcdef!2sCassidy's%20Pizza!5e0!3m2!1sen!2sus!4v1234567890123!5m2!1sen!2sus"
                width="100%"
                height="200"
                style={{ border: 0 }}
                allowFullScreen
                loading="lazy"
                referrerPolicy="no-referrer-when-downgrade"
                title="Cassidy's Pizza Location"
              ></iframe>
            </div>
          </div>


        </div>
        
        <div className="border-t border-cream-white/20 mt-8 pt-8 text-center">
          <p className="text-white">
            &copy; {new Date().getFullYear()} <span className="font-bold">Cassidy's Pizza</span>. All rights reserved.
          </p>
          <p className="mt-2 text-xs text-cream-white/70">
            Website by{" "}
            <a
              href="https://michaelhammillconsulting.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-white focus-visible:text-white"
            >
              Michael Hammill Consulting
            </a>
          </p>
        </div>
      </div>
    </footer>
  );
}
