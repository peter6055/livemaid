/**
 * Renders the navbar above the docs content, next to the sidebar.
 */
import React from "react";
import Main from "@theme-original/DocRoot/Layout/Main";
import Navbar from "@theme/Navbar";
import styles from "./styles.module.css";

export default function MainWrapper(props) {
  return (
    <div className={styles.mainWrapper}>
      <Navbar />
      <Main {...props} />
    </div>
  );
}
