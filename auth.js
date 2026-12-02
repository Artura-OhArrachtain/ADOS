// auth.js - Firebase Google Authentication for ADOS
import { getAuth, signInWithPopup, GoogleAuthProvider, signOut } from "firebase/auth";
import { app } from "./firebase-config";

// Initialize Firebase Auth
const auth = getAuth(app);

// Google Provider with Calendar scope
const provider = new GoogleAuthProvider();
provider.addScope('https://www.googleapis.com/auth/calendar.events.readwrite');

// ✅ Sign In with Google
export const loginWithGoogle = async () => {
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = credential?.accessToken;
    const user = result.user;
    
    // Store tokens and user info in localStorage
    localStorage.setItem('googleAccessToken', accessToken || '');
    localStorage.setItem('googleUserId', user.uid);
    localStorage.setItem('googleDisplayName', user.displayName);
    localStorage.setItem('googleIsLoggedIn', 'true');
    
    // Show successful login message
    showToast("Google signed in", `Welcome, ${user.displayName}`);
    
    return { success: true, user };
  } catch (error) {
    console.error('Google Sign-In failed:', error);
    if (error.code === 'account-selection-aborted') {
      showToast("Sign in cancelled", "User cancelled the operation");
    } else if (error.code === 'popup-closed') {
      showToast("Sign in cancelled", "Window was closed before sign in completed");
    } else {
      showToast("Sign in failed", error.message || "Unknown error");
    }
    return { success: false, error: error.message };
  }
};

// ✅ Sign Out
export const logoutGoogle = async () => {
  try {
    await signOut(auth);
    // Clear all Google-related localStorage
    localStorage.removeItem('googleAccessToken');
    localStorage.removeItem('googleUserId');
    localStorage.removeItem('googleDisplayName');
    localStorage.removeItem('googleIsLoggedIn');
    
    // Show confirmation
    showToast("Google signed out", "Your account has been signed out");
    
    // Reload page to reset UI state
    location.reload();
    return { success: true };
  } catch (error) {
    console.error('Google Sign-Out failed:', error);
    return { success: false, error: error.message };
  }
};

// ✅ Check if user is logged in
export const isGoogleLoggedIn = () => {
  return localStorage.getItem('googleIsLoggedIn') === 'true';
};

export const getGoogleUser = () => {
  return {
    displayName: localStorage.getItem('googleDisplayName') || 'Guest',
    uid: localStorage.getItem('googleUserId') || '',
    accessToken: localStorage.getItem('googleAccessToken') || '',
    isLoggedIn: isGoogleLoggedIn()
  };
};

// ✅ Helper: Check if Google Calendar is connected
export const isGoogleCalendarConnected = () => {
  return isGoogleLoggedIn() && !!localStorage.getItem('googleAccessToken');
};
EOF