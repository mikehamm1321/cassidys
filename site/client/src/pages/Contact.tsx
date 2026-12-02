import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { MapPin, Clock, Phone, Mail } from "lucide-react";

export default function Contact() {
  const handleCallOrder = () => {
    window.location.href = "tel:+18317242271";
  };

  const handleOnlineOrder = () => {
    alert("Online ordering system would be integrated here");
  };

  return (
    <div className="pt-16 md:pt-24 min-h-screen bg-dark-brown vintage-texture">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-20">
        <div className="text-center mb-16">
          <h1 className="font-playfair text-4xl md:text-5xl font-bold text-cream-white mb-4">
            Visit <span className="text-warm-gold">Cassidy's</span>
          </h1>
          <p className="text-xl text-cream-white/80 max-w-2xl mx-auto">
            Come experience authentic Italian tradition in the heart of the city
          </p>
        </div>
        
        <div className="grid lg:grid-cols-2 gap-12">
          {/* Contact Information */}
          <div>
            <div className="space-y-8">
              {/* Address */}
              <div className="flex items-start space-x-4">
                <div className="w-12 h-12 bg-burgundy rounded-full flex items-center justify-center gold-border flex-shrink-0">
                  <MapPin className="text-cream-white h-6 w-6" />
                </div>
                <div>
                  <h3 className="font-playfair text-2xl font-bold text-cream-white mb-2">Address</h3>
                  <p className="text-cream-white/90 text-lg">
                    123 Little Italy Street<br />
                    Downtown District<br />
                    New York, NY 10013
                  </p>
                </div>
              </div>
              
              {/* Hours */}
              <div className="flex items-start space-x-4">
                <div className="w-12 h-12 bg-warm-gold rounded-full flex items-center justify-center gold-border flex-shrink-0">
                  <Clock className="text-dark-brown h-6 w-6" />
                </div>
                <div>
                  <h3 className="font-playfair text-2xl font-bold text-cream-white mb-2">Hours</h3>
                  <div className="text-cream-white/90 text-lg space-y-1">
                    <p>Monday - Thursday: 11:00 AM - 10:00 PM</p>
                    <p>Friday - Saturday: 11:00 AM - 11:00 PM</p>
                    <p>Sunday: 12:00 PM - 9:00 PM</p>
                  </div>
                </div>
              </div>
              
              {/* Contact */}
              <div className="flex items-start space-x-4">
                <div className="w-12 h-12 bg-sage-green rounded-full flex items-center justify-center gold-border flex-shrink-0">
                  <Phone className="text-cream-white h-6 w-6" />
                </div>
                <div>
                  <h3 className="font-playfair text-2xl font-bold text-cream-white mb-2">Contact</h3>
                  <div className="text-cream-white/90 text-lg space-y-1">
                    <p>Phone: (555) 123-PIZZA</p>
                    <p>Email: hello@cassidyspizzeria.com</p>
                  </div>
                </div>
              </div>
            </div>
            
            {/* Order Buttons */}
            <div className="mt-12 space-y-4">
              <Button 
                onClick={handleCallOrder}
                className="w-full bg-burgundy hover:bg-burgundy/80 text-cream-white px-8 py-4 rounded-lg font-semibold text-lg gold-border transform hover:scale-105 transition-all duration-300"
              >
                <Phone className="mr-2 h-5 w-5" />
                Call to Order: (555) 123-PIZZA
              </Button>
              <Button 
                onClick={handleOnlineOrder}
                className="w-full bg-warm-gold hover:bg-warm-gold/80 text-dark-brown px-8 py-4 rounded-lg font-semibold text-lg gold-border transform hover:scale-105 transition-all duration-300"
              >
                <Mail className="mr-2 h-5 w-5" />
                Order Online for Pickup
              </Button>
            </div>
          </div>
          
          {/* Map and Additional Info */}
          <div className="space-y-8">
            {/* Map Placeholder */}
            <Card className="bg-cream-white rounded-2xl gold-border overflow-hidden">
              <div className="h-96 bg-gray-200 flex items-center justify-center">
                <div className="text-center">
                  <MapPin className="mx-auto h-16 w-16 text-charcoal/50 mb-4" />
                  <p className="text-charcoal/70 text-lg font-semibold">Interactive Map</p>
                  <p className="text-charcoal/50">Google Maps Integration</p>
                  <Button 
                    className="mt-4 bg-burgundy text-cream-white hover:bg-burgundy/80"
                    onClick={() => window.open("https://www.google.com/maps/place/123+Little+Italy+Street,+New+York,+NY+10013", "_blank")}
                  >
                    View on Google Maps
                  </Button>
                </div>
              </div>
            </Card>

            {/* Additional Information */}
            <Card className="bg-cream-white rounded-2xl gold-border">
              <CardContent className="p-6">
                <h3 className="font-playfair text-2xl font-bold text-charcoal mb-4">Planning Your Visit</h3>
                <div className="space-y-4 text-charcoal/80">
                  <div>
                    <h4 className="font-semibold text-charcoal mb-1">Parking</h4>
                    <p>Street parking available. Municipal lot 2 blocks east on Mulberry Street.</p>
                  </div>
                  <div>
                    <h4 className="font-semibold text-charcoal mb-1">Reservations</h4>
                    <p>We accept reservations for parties of 6 or more. Call ahead during peak hours.</p>
                  </div>
                  <div>
                    <h4 className="font-semibold text-charcoal mb-1">Takeout & Delivery</h4>
                    <p>Available through our online ordering system and third-party delivery partners.</p>
                  </div>
                  <div>
                    <h4 className="font-semibold text-charcoal mb-1">Special Events</h4>
                    <p>Private dining room available for special occasions. Contact us for details.</p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
