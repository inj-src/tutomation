export default defineContentScript({
  matches: ["https://teacher.udvash-unmesh.com/*"],
  main() {
    // Site actions and the approval dialog are added in build steps 5 and 7.
  },
})
