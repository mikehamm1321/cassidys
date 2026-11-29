import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { merchandiseItems } from "@/data/merchandiseData";
import { Store, ExternalLink } from "lucide-react";

export default function Merchandise() {
  const handleShopClick = (item: any) => {
    if (item.shopifyUrl) {
      window.open(item.shopifyUrl, '_blank');
    } else {
      alert("Shopify store integration would open here");
    }
  };

  const handleVisitStore = () => {
    window.open("https://cassidys-pizzeria.myshopify.com", '_blank');
  };

  return (
    <div className="pt-16 md:pt-24 min-h-screen bg-cream-white vintage-texture">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-20">
        <div className="text-center mb-16">
          <h1 className="font-playfair text-4xl md:text-5xl font-bold text-charcoal mb-4">
            Take Cassidy's <span className="text-burgundy">Home</span>
          </h1>
          <p className="text-xl text-charcoal/80 max-w-2xl mx-auto">
            Show your love for authentic Italian cuisine with our exclusive merchandise
          </p>
        </div>
        
        <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-8">
          {merchandiseItems.map((item) => (
            <Card key={item.id} className="bg-white rounded-2xl overflow-hidden menu-card transition-all duration-300 gold-border">
              <div className={`h-48 ${item.color} flex items-center justify-center`}>
                <span className="text-6xl">{item.icon}</span>
              </div>
              <CardContent className="p-6">
                <h3 className="font-playfair text-xl font-bold text-charcoal mb-2">{item.name}</h3>
                <p className="text-charcoal/80 mb-4">{item.description}</p>
                <div className="flex justify-between items-center">
                  <span className="font-playfair text-xl font-bold text-burgundy">
                    ${item.price}
                  </span>
                  <Button 
                    onClick={() => handleShopClick(item)}
                    className="bg-burgundy hover:bg-burgundy/80 text-cream-white px-4 py-2 rounded-lg font-semibold transition-colors duration-300 text-sm"
                  >
                    Shop Now
                    <ExternalLink className="ml-1 h-3 w-3" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
        
        <div className="text-center mt-12">
          <Button 
            onClick={handleVisitStore}
            className="bg-warm-gold hover:bg-warm-gold/80 text-dark-brown px-8 py-4 rounded-lg font-semibold text-lg gold-border transform hover:scale-105 transition-all duration-300"
          >
            <Store className="mr-2 h-5 w-5" />
            Visit Our Shopify Store
            <ExternalLink className="ml-2 h-5 w-5" />
          </Button>
        </div>

        {/* Additional Info Section */}
        <div className="mt-20 bg-white rounded-2xl p-8 gold-border">
          <div className="text-center">
            <h2 className="font-playfair text-3xl font-bold text-charcoal mb-4">
              Why Choose Cassidy's <span className="text-burgundy">Merchandise?</span>
            </h2>
            <p className="text-charcoal/80 text-lg leading-relaxed max-w-3xl mx-auto mb-8">
              Each piece of our merchandise is carefully selected to represent the quality and tradition that defines Cassidy's Pizzeria. 
              From our vintage-inspired t-shirts to our professional-grade kitchen aprons, every item tells the story of our family's commitment to excellence.
            </p>
            <div className="grid md:grid-cols-3 gap-6">
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 bg-burgundy rounded-full flex items-center justify-center">
                  <span className="text-cream-white text-2xl">✨</span>
                </div>
                <h3 className="font-playfair text-xl font-bold text-charcoal mb-2">Premium Quality</h3>
                <p className="text-charcoal/70">Only the finest materials and printing techniques</p>
              </div>
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 bg-warm-gold rounded-full flex items-center justify-center">
                  <span className="text-dark-brown text-2xl">🚚</span>
                </div>
                <h3 className="font-playfair text-xl font-bold text-charcoal mb-2">Fast Shipping</h3>
                <p className="text-charcoal/70">Quick delivery to your door nationwide</p>
              </div>
              <div className="text-center">
                <div className="w-16 h-16 mx-auto mb-4 bg-sage-green rounded-full flex items-center justify-center">
                  <span className="text-cream-white text-2xl">💝</span>
                </div>
                <h3 className="font-playfair text-xl font-bold text-charcoal mb-2">Perfect Gifts</h3>
                <p className="text-charcoal/70">Share the Cassidy's experience with loved ones</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
