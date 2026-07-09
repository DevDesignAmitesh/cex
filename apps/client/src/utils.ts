export const HTTP_URL= "http://localhost:4000";
export const WS_URL = "ws://localhost:8080";
// export const HTTP_URL= "https://cex-http.amitesh.work";
// export const WS_URL = "wss://cex-ws.amitesh.work";

type NavItemsProps = {
  href: string;
  label: string
}

export const navItems: NavItemsProps[] = [
  {
    href: "/trade/INR-AXIS",
    label: "trade"
  },
];

type ShowcaseScreenProps = {
  content: string
}

export const showcaseScreen1: ShowcaseScreenProps[] = [
  {
    content: "10+ networks. One unified wallet",
  },
  {
    content: "Zero-fee swaps and bridging across networks",
  },
  {
    content: "Manage crypto, DeFi positions, and NFTs in one place",
  },
  {
    content: "Explore and access dApps natively",
  },
  {
    content: "Move assets instantly between wallet and exchange",
  },
]

type FooterProps = {
  content: string
  isHeading?: boolean
}

export const footer1: FooterProps[] = [
  {
    content: "company",
    isHeading: true
  },
  {
    content: "about",
    isHeading: false
  },
  {
    content: "careers",
    isHeading: false
  },
  {
    content: "contact",
    isHeading: false
  },
]