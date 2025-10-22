# Use an official Node.js runtime as the base image
# Using 'slim' for a smaller image size
FROM node:18-slim

# Set the working directory inside the container
WORKDIR /usr/src/app

# Copy package.json and package-lock.json to the working directory
COPY package*.json ./

# Install production dependencies
# --only=production ensures that devDependencies are not installed
RUN npm install --only=production

# Copy the rest of your application code to the working directory
COPY . .

# Expose the port your app will run on.
# Cloud Run will automatically provide the PORT environment variable.
EXPOSE 3001

# The command to start your application
CMD ["node", "server.js"]