import { uploadPhoto } from '../photos/uploadPhoto'

// Upload a captured photo to Firebase Storage under compliance/{orgId}/{uid}/{ts}-{name} and return
// the public download URL. The backend stores only the URL string on the ComplianceLog.
export const uploadCompliancePhoto = (file: File, orgId: string) => uploadPhoto(file, orgId, 'compliance')
