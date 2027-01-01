/**
 * Adds the site logo to the top of the desktop sidebar, where the navbar
 * would normally carry it.
 */
import React, { useEffect } from "react";
import { useLocation } from "@docusaurus/router";
import DocSidebar from "@theme-original/DocSidebar";
import Logo from "@theme-original/Logo";
import styles from "./styles.module.css";

export default function DocSidebarWrapper(props) {
  const location = useLocation();

  useEffect(() => {
    // Keep the active item visible when the sidebar scrolls.
    setTimeout(() => {
      const activeItem = document.querySelector(".menu__link--active");
      if (activeItem && activeItem.scrollIntoView) {
        activeItem.scrollIntoView({ block: "center", behavior: "auto" });
      }
    }, 100);
  }, [location.pathname]);

  return (
    <>
      <Logo className={styles.logo} />
      <DocSidebar {...props} />
    </>
  );
}
