import { User } from '../models/user.model.js';
import jwt from 'jsonwebtoken';

export const verifyJWT = (req, res, next) => {
    try {
        // Prefer the explicit Authorization header (the dashboard's localStorage
        // token) over the cookie. The `accessToken` cookie is shared by every
        // role and can be stale, so when a request carries both (fetch with
        // credentials: 'include'), a dead cookie must not shadow a valid header.
        const headerToken = req.header("Authorization")?.replace("Bearer ", "").trim();
        const candidates = [headerToken, req.cookies?.accessToken].filter(Boolean);

        if (!candidates.length) {
            return res.status(401).json({ message: "Unauthorized request: No token provided" });
        }

        let decodedToken = null;
        for (const candidate of candidates) {
            try {
                decodedToken = jwt.verify(candidate, process.env.ACCESS_TOKEN_SECRET);
                break;
            } catch {
                // try the next token
            }
        }
        if (!decodedToken) {
            return res.status(401).json({ message: "Unauthorized request: Invalid token" });
        }
        req.id = decodedToken._id;

        User.findById(decodedToken._id).select("-password -refreshToken").then(user => {
            if (!user) {
                return res.status(401).json({ message: "Unauthorized request: User not found" });
            }

            if (user.type !== 'manager') {
                return res.status(403).json({ message: "Access denied: Manager role required" });
            }

            req.user = user;
            req.role = user.type;
            next();
        }).catch(() => {
            return res.status(500).json({ message: "Internal Server Error" });
        });

    } catch (error) {
        return res.status(401).json({ message: "Unauthorized request: Invalid token" });
    }
};
