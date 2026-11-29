import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { Menu, Phone } from "lucide-react";
import logoPath from "@assets/Untitled_design(5)_1787528438818.png";

export default function Navigation() {
  const [location] = useLocation();
  const [isOpen, setIsOpen] = useState(false);

  const navItems = [
    { href: "/", label: "Home" },
    { href: "/menu", label: "Menu" },
    { href: "/about", label: "About" },
    { href: "#contact", label: "Contact", scroll: true },
  ];

  const handleOrderClick = () => {
    window.open("tel:+18317242271", "_self");
  };



  const handleContactClick = () => {
    // Always scroll to footer section regardless of page
    const footerSection = document.querySelector('footer');
    if (footerSection) {
      footerSection.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const handleLogoClick = () => {
    // If already on home page, scroll to top
    if (location === '/') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      // Navigate to home page
      window.location.href = '/';
    }
  };

  const handleHomeClick = () => {
    // If already on home page, scroll to top
    if (location === '/') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    // Otherwise, Link component will handle navigation
  };

  const handleMenuClick = () => {
    // If already on menu page, scroll to top
    if (location === '/menu') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    // Otherwise, Link component will handle navigation
  };

  return (
    <nav className="fixed top-0 w-full z-50 bg-white/95 backdrop-blur-sm shadow-lg">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex justify-between items-center h-16 md:h-24">
          {/* Logo */}
          <button onClick={handleLogoClick} className="flex items-center -ml-2">
            <img 
              src={logoPath} 
              alt="Cassidy's Pizzeria Logo" 
              className="w-20 h-20 md:w-28 md:h-28 object-contain -translate-y-1"
            />
            <div className="hidden sm:flex items-center ml-2 md:ml-3">
              <p className="font-dancing text-lg md:text-xl font-bold whitespace-nowrap" style={{ fontFamily: "'Dancing Script', cursive", color: '#800020' }}>Best Pizza in Town</p>
            </div>
          </button>
          
          {/* Desktop Navigation */}
          <div className="hidden md:flex space-x-8">
            {navItems.map((item) => (
              item.scroll ? (
                <button
                  key={item.href}
                  onClick={handleContactClick}
                  className="transition-colors duration-300 font-semibold text-black hover:text-warm-gold"
                >
                  {item.label}
                </button>
              ) : item.href === '/' ? (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={handleHomeClick}
                  className={`transition-colors duration-300 font-semibold ${
                    location === item.href
                      ? "text-black"
                      : "text-black hover:text-warm-gold"
                  }`}
                >
                  {item.label}
                </Link>
              ) : item.href === '/menu' ? (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={handleMenuClick}
                  className={`transition-colors duration-300 font-semibold ${
                    location === item.href
                      ? "text-black"
                      : "text-black hover:text-warm-gold"
                  }`}
                >
                  {item.label}
                </Link>
              ) : (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`transition-colors duration-300 font-semibold ${
                    location === item.href
                      ? "text-black"
                      : "text-black hover:text-warm-gold"
                  }`}
                >
                  {item.label}
                </Link>
              )
            ))}
          </div>
          
          {/* Order Button */}
          <div className="hidden md:block">
            <Button
              onClick={handleOrderClick}
              className="bg-burgundy hover:bg-burgundy/80 text-cream-white px-6 py-3 rounded-lg font-semibold gold-border transform hover:scale-105 transition-all duration-300"
            >
              <Phone className="mr-2 h-4 w-4" />
              (831) 724-2271
            </Button>
          </div>
          
          {/* Mobile Menu */}
          <Sheet open={isOpen} onOpenChange={setIsOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" className="md:hidden text-burgundy">
                <Menu className="h-6 w-6" />
              </Button>
            </SheetTrigger>
            <SheetContent side="right" className="bg-dark-brown/98 border-warm-gold">
              <div className="flex flex-col space-y-4 mt-8">
                {navItems.map((item) => (
                  item.scroll ? (
                    <button
                      key={item.href}
                      onClick={() => {
                        handleContactClick();
                        setIsOpen(false);
                      }}
                      className="transition-colors duration-300 font-semibold py-2 text-cream-white hover:text-warm-gold text-left"
                    >
                      {item.label}
                    </button>
                  ) : item.href === '/' ? (
                    <Link
                      key={item.href}
                      href={item.href}
                      className={`transition-colors duration-300 font-semibold py-2 ${
                        location === item.href
                          ? "text-warm-gold"
                          : "text-cream-white hover:text-warm-gold"
                      }`}
                      onClick={() => {
                        handleHomeClick();
                        setIsOpen(false);
                      }}
                    >
                      {item.label}
                    </Link>
                  ) : item.href === '/menu' ? (
                    <Link
                      key={item.href}
                      href={item.href}
                      className={`transition-colors duration-300 font-semibold py-2 ${
                        location === item.href
                          ? "text-warm-gold"
                          : "text-cream-white hover:text-warm-gold"
                      }`}
                      onClick={() => {
                        handleMenuClick();
                        setIsOpen(false);
                      }}
                    >
                      {item.label}
                    </Link>
                  ) : (
                    <Link
                      key={item.href}
                      href={item.href}
                      className={`transition-colors duration-300 font-semibold py-2 ${
                        location === item.href
                          ? "text-warm-gold"
                          : "text-cream-white hover:text-warm-gold"
                      }`}
                      onClick={() => setIsOpen(false)}
                    >
                      {item.label}
                    </Link>
                  )
                ))}
                <Button
                  onClick={() => {
                    handleOrderClick();
                    setIsOpen(false);
                  }}
                  className="bg-burgundy hover:bg-burgundy/80 text-cream-white px-6 py-3 rounded-lg font-semibold gold-border mt-4"
                >
                  <Phone className="mr-2 h-4 w-4" />
                  (831) 724-2271
                </Button>
              </div>
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </nav>
  );
}
