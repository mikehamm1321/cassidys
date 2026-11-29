# Cassidy's Pizza - Restaurant Website

## Overview

This is a full-stack web application for Cassidy's Pizza, a family-owned pizzeria. The application serves as both a digital menu showcase and a potential ordering platform, built with modern web technologies to provide an authentic Italian dining experience online.

## Current Design Authority

The user supplied `redesign/prototype/` as the finished, approved design for an exact React port, not as a creative reference. It supersedes older visual descriptions below. Follow its markup and design system when maintaining the four public pages.

Homepage exceptions: the user requested restoring photo carousels, removing numbered image captions and pause buttons, and replacing the beer-name list with only "Premium beer selection". Keep these changes rather than reverting the homepage to the static prototype.

Preserve the existing copy (including spellings), image files, alt text, routes, link destinations, and SEO metadata unless the user explicitly requests changes. The unmodified content-parity checker and baseline in `redesign/tools/` protect this requirement; fix the implementation rather than weakening those checks.

## System Architecture

### Frontend Architecture
- **Framework**: React 18 with TypeScript
- **Routing**: Wouter for lightweight client-side routing
- **Styling**: The approved Cassidy's design system, with TailwindCSS/shadcn styles retained underneath
- **UI Components**: Radix UI primitives with shadcn/ui component library
- **State Management**: React Query (TanStack Query) for server state
- **Build Tool**: Vite for fast development and optimized builds

### Backend Architecture
- **Runtime**: Node.js with Express.js framework
- **Language**: TypeScript with ES modules
- **API Design**: RESTful API structure
- **Development Setup**: Hot module replacement with Vite integration

### Data Storage Solutions
- **Primary Database**: PostgreSQL (configured via Drizzle)
- **ORM**: Drizzle ORM for type-safe database operations
- **Development Storage**: In-memory storage implementation for rapid prototyping
- **Schema Management**: Drizzle migrations with shared schema definitions

## Key Components

### Client-Side Components
- **Navigation System**: Responsive navigation with mobile sheet menu
- **Page Components**: Home, Menu, Full Menu, About, Contact, Merchandise
- **UI Components**: Complete set of accessible components from shadcn/ui
- **Asset Management**: Static assets served from attached_assets directory

### Server-Side Components
- **Express Server**: Main application server with middleware stack
- **Route Handlers**: API endpoints for menu items and order processing
- **Storage Layer**: Abstracted storage interface supporting multiple implementations
- **Development Tools**: Vite middleware integration for seamless development

### Shared Components
- **Database Schema**: Shared TypeScript schema definitions for pizzas, merchandise, and orders
- **Type Safety**: Full end-to-end type safety with TypeScript

## Data Flow

1. **Client Requests**: React components make API calls using React Query
2. **Server Processing**: Express routes handle requests and interact with storage layer
3. **Database Operations**: Drizzle ORM manages database interactions with type safety
4. **Response Handling**: Structured JSON responses with proper error handling
5. **Client Updates**: React Query manages cache invalidation and UI updates

## External Dependencies

### Core Dependencies
- **Database**: Neon serverless PostgreSQL for production
- **UI Framework**: Radix UI primitives for accessibility
- **Development**: Various Vite plugins for enhanced development experience
- **Forms**: React Hook Form with Zod validation
- **Date Handling**: date-fns for date manipulation

### Development Tools
- **Type Checking**: TypeScript with strict configuration
- **Code Quality**: ESLint and Prettier (implied by common practices)
- **Build Optimization**: Vite with React plugin and runtime error overlay

## Deployment Strategy

### Build Process
- **Client Build**: Vite builds React application to `dist/public`
- **Server Build**: esbuild bundles server code to `dist/index.js`
- **Production**: Single Node.js process serves both static files and API

### Environment Configuration
- **Development**: `npm run dev` with hot reloading
- **Production**: `npm run build && npm start`
- **Database**: Environment variable configuration for DATABASE_URL

### Asset Management
- **Static Assets**: Served from attached_assets directory
- **Image Optimization**: Direct asset serving with proper caching headers
- **Font Loading**: Google Fonts integration for Italian typography

## User Preferences

Preferred communication style: Simple, everyday language.

## Recent Changes

- July 02, 2025: Completely restructured Menu page based on PDF menu structure
- Removed all pricing information across all menu sections per user request
- Updated Create Your Own section to show only sizes and toppings (removed pricing subheaders)
- Reformatted Appetizers section: Wings (5/10 piece), Garlic Twists (Small: 3 piece, Large: 6 piece), Garlic Bread (Regular/With Cheese)
- Updated Sandwiches section to remove all pricing
- Simplified Salads to only show "To Go Salad" option
- Added banner images: combination pizza, buffalo wings, garlic twists
- Fixed CSS import order issue for Google Fonts
- Maintained burgundy/gold color scheme and rustic wood texture design
- January 10, 2025: Removed merchandise section from home page and navigation
- Cleaned up all merchandise-related code, imports, and state management
- January 19, 2025: Reinstated merchandise section on home page and navigation
- Added merchandise showcase section displaying first 4 items with link to full merchandise page
- Restored merchandise navigation link and routing functionality
- Updated navigation for mobile optimization: h-16 on mobile, h-24 on desktop
- Mobile navigation now shows only logo (smaller size) and menu button for less obstruction
- Updated all pages to use responsive padding: pt-16 on mobile, pt-24 on desktop
- Fixed mobile hero section layout with appropriate top margin (mt-16)
- Fixed Contact page phone number to use correct Cassidy's number (831) 724-2271
- February 2, 2025: Added new merchandise section with full-screen slideshow layout
- Merchandise section matches "Fresh Ingredients" style with large background images, centered text overlay, and navigation arrows
- Displays hoodie, t-shirt, and trucker hat with automatic transitions every 4 seconds
- Text overlay reads "Represent with Cassidy's Merch" in Dancing Script font

## Changelog

Changelog:
- July 02, 2025. Initial setup