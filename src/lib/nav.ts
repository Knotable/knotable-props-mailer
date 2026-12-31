export type NavItem = {
  label: string;
  href: string;
  description: string;
};

export const dashboardNav: NavItem[] = [
  {
    label: "Composer",
    href: "/email/composer",
    description: "Write and preview",
  },
  {
    label: "Templates",
    href: "/email/templates",
    description: "Reusable starting points",
  },
  {
    label: "Queue",
    href: "/email/schedule",
    description: "Drafts and sending",
  },
  {
    label: "Sends",
    href: "/email/sends",
    description: "History and previews",
  },
  {
    label: "Monitor",
    href: "/email/monitor",
    description: "Campaign status",
  },
  {
    label: "AWS Send",
    href: "/email/aws-native",
    description: "Durable batch control",
  },
  {
    label: "Analytics",
    href: "/email/analytics",
    description: "Delivery health",
  },
  {
    label: "Storage",
    href: "/email/storage",
    description: "Database size",
  },
  {
    label: "Lists",
    href: "/lists",
    description: "Members and imports",
  },
  {
    label: "People",
    href: "/people",
    description: "Master contact records",
  },
  {
    label: "Account",
    href: "/account",
    description: "Password and email",
  },
  {
    label: "Users",
    href: "/users",
    description: "Admin access",
  },
  {
    label: "Plans",
    href: "/plans",
    description: "Run Claude's instructions",
  },
];
