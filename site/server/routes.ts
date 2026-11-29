import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";

export async function registerRoutes(app: Express): Promise<Server> {
  // Menu API routes
  app.get("/api/menu", async (req, res) => {
    try {
      // In a real implementation, this would fetch from storage
      // For now, return static menu data
      const menuItems = [
        {
          id: 1,
          name: "Margherita Classica",
          description: "San Marzano tomatoes, fresh mozzarella di bufala, basil, extra virgin olive oil",
          price: "18.00",
          image: "https://images.unsplash.com/photo-1604068549290-dea0e4a305ca",
          category: "Classic"
        },
        // Add more items as needed
      ];
      res.json(menuItems);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch menu items" });
    }
  });

  // Order placement API
  app.post("/api/orders", async (req, res) => {
    try {
      const { customerName, customerPhone, customerEmail, items, total } = req.body;
      
      if (!customerName || !customerPhone || !items || !total) {
        return res.status(400).json({ message: "Missing required order information" });
      }

      // In a real implementation, this would save to storage
      const order = {
        id: Date.now(), // Simple ID generation for demo
        customerName,
        customerPhone,
        customerEmail,
        items: JSON.stringify(items),
        total,
        status: "pending"
      };

      res.status(201).json({ 
        message: "Order placed successfully", 
        orderId: order.id,
        estimatedTime: "25-30 minutes"
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to place order" });
    }
  });

  // Contact form submission API
  app.post("/api/contact", async (req, res) => {
    try {
      const { name, email, phone, message } = req.body;
      
      if (!name || !email || !message) {
        return res.status(400).json({ message: "Missing required contact information" });
      }

      // In a real implementation, this would send an email or save to database
      console.log("Contact form submission:", { name, email, phone, message });

      res.json({ message: "Contact form submitted successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to submit contact form" });
    }
  });

  // Business information API
  app.get("/api/business-info", async (req, res) => {
    try {
      const businessInfo = {
        name: "Cassidy's Pizzeria",
        address: {
          street: "123 Little Italy Street",
          city: "New York",
          state: "NY",
          zip: "10013"
        },
        phone: "(555) 123-PIZZA",
        email: "hello@cassidyspizzeria.com",
        hours: {
          "Monday": "11:00 AM - 10:00 PM",
          "Tuesday": "11:00 AM - 10:00 PM",
          "Wednesday": "11:00 AM - 10:00 PM",
          "Thursday": "11:00 AM - 10:00 PM",
          "Friday": "11:00 AM - 11:00 PM",
          "Saturday": "11:00 AM - 11:00 PM",
          "Sunday": "12:00 PM - 9:00 PM"
        },
        socialMedia: {
          facebook: "https://facebook.com/cassidyspizzeria",
          instagram: "https://instagram.com/cassidyspizzeria",
          googleBusiness: "https://www.google.com/maps/place/123+Little+Italy+Street,+New+York,+NY+10013"
        }
      };

      res.json(businessInfo);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch business information" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
